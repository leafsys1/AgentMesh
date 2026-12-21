import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import { db, json, many, one, transaction } from '../database/index.js';
import { ensure, hidden } from './errors.js';
import { event, notify } from './journal.js';
import workPolicy from '../contracts/work-policy.json' with { type: 'json' };
import { projects, projectRoles, visibleTask } from './access.js';
import {
  AM_PROJECT_CATEGORIES,
  hasBuiltinDevCodexWeb,
  resolveAmCategoryProject,
  resolveAmTaskWorkspace,
  sanitizeTaskSubdirName,
  isAmCategoryPath,
  resolveCodexWebTarget,
  resolveAuthorizedCodexWebTarget,
  pushExternalCodexWebDispatch,
  readCodexWebFile,
  verifyAuthorizedCodexWebAuth,
  pushAuthorizedCodexWebDispatch,
  issueDelegatedCodexWebLaunch,
  bootstrapCodexWebProjectAndSkills,
  bootstrapCodexWebForActor,
  normalizeSafeProjectPath,
  sanitizeAmTemplateProjectName,
  persistTemplateSkillBundle,
  importSkillsFromRepoOrPath,
  provisionCustomTemplateOnCodexWeb,
} from './codexweb-adapter.js';
import { resolveAndCompileSkillGraph, resolveSkillVersions, projectLiveSkillGraph } from './skill-flow-parser.js';
import {
  COMPUTE_ENV_DIR_NAME,
  provisionComputeEnvToCodexWeb,
  resolveAuthorizedWorkflowComputePool,
  revokeComputeEnvFromCodexWeb,
} from './tuning-compute-env.js';

const FORBIDDEN_MUTATIONS = ['AGENTS.md', 'SKILL.md', 'Handoff'];

let schemaReadyPromise = null;
export async function ensureTuningSchema() {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      // Production runs under least-privilege DB role (hub_app, no DDL privileges).
      // Fast read-only catalog check: if migrations 036.sql + 037.sql are already applied, skip all DDL.
      try {
        const probe = await one(
          `SELECT
             to_regclass('public.tuning_workflows') IS NOT NULL AS has_wf,
             to_regclass('public.tuning_codexweb_grants') IS NOT NULL AS has_grants,
             to_regclass('public.tuning_overseers') IS NOT NULL AS has_ov,
             to_regclass('public.tuning_oversight_findings') IS NOT NULL AS has_find,
             to_regclass('public.tuning_task_templates') IS NOT NULL AS has_tpl,
             to_regclass('public.tuning_preset_template_configs') IS NOT NULL AS has_preset,
             EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='tuning_branches' AND column_name='reasoning_effort') AS has_br_col,
             EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='tuning_branches' AND column_name='backup_delegates_json') AS has_split_col,
             EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='tuning_waits' AND column_name='kind') AS has_wait_kind,
             EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='tuning_task_templates' AND column_name='default_llm_model') AS has_tpl_col,
             EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='tuning_oversight_findings' AND column_name='source_dispatch_id') AS has_find_col`,
        );
        if (
          probe?.has_wf && probe?.has_grants && probe?.has_ov && probe?.has_find
          && probe?.has_tpl && probe?.has_preset && probe?.has_br_col && probe?.has_split_col && probe?.has_wait_kind && probe?.has_tpl_col && probe?.has_find_col
        ) {
          return;
        }
      } catch {
        // Fall through to dev DDL self-heal
      }
      await db.query(`ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS target_agent_id text NOT NULL DEFAULT 'managed-default'`);
      await db.query(`ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS target_agent_name text NOT NULL DEFAULT '内置托管 CodexWeb（开发预览）'`);
      await db.query(`ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS target_agent_kind text NOT NULL DEFAULT 'managed'`);
      await db.query(`ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS candidate_resources_json jsonb NOT NULL DEFAULT '[]'::jsonb`);
      await db.query(`ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS resource_history_json jsonb NOT NULL DEFAULT '[]'::jsonb`);
      await db.query(`ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS closeout_json jsonb NOT NULL DEFAULT '{}'::jsonb`);
      await db.query(`ALTER TABLE tuning_workflows DROP CONSTRAINT IF EXISTS tuning_workflows_stage_check`);
      await db.query(`ALTER TABLE tuning_workflows ADD CONSTRAINT tuning_workflows_stage_check CHECK (stage IN ('single_boot_baseline','bottleneck_profile','parallel_explore','formal_verify','delivery_closeout','independent_review','completed','paused','aborted'))`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS harness text NOT NULL DEFAULT 'dsh'`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS llm_provider text NOT NULL DEFAULT ''`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS llm_model text NOT NULL DEFAULT ''`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS reasoning_effort text NOT NULL DEFAULT ''`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS skills_json jsonb NOT NULL DEFAULT '[]'::jsonb`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS agents_preset_mode text NOT NULL DEFAULT 'overlay'`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS agents_preset_text text NOT NULL DEFAULT ''`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS current_resource_node text`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS runtime_context_json jsonb NOT NULL DEFAULT '{}'::jsonb`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS handoff_history_json jsonb NOT NULL DEFAULT '[]'::jsonb`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS step_flow_json jsonb NOT NULL DEFAULT '[]'::jsonb`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS assignee_member_id text`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS delegation_status text NOT NULL DEFAULT 'none'`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS delegation_json jsonb NOT NULL DEFAULT '{}'::jsonb`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS target_agent_id text`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS target_agent_name text`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS target_agent_kind text`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS target_agent_owner_id text`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS codexweb_grant_id text`);
      await db.query(`ALTER TABLE tuning_dispatches ADD COLUMN IF NOT EXISTS target_agent_id text NOT NULL DEFAULT 'managed-default'`);
      await db.query(`ALTER TABLE tuning_dispatches ADD COLUMN IF NOT EXISTS harness text NOT NULL DEFAULT 'dsh'`);
      await db.query(`ALTER TABLE tuning_dispatches ADD COLUMN IF NOT EXISTS objective_version integer`);
      await db.query(`UPDATE tuning_dispatches SET objective_version = COALESCE((payload_json->>'objective_version')::int, 1) WHERE objective_version IS NULL`);
      await db.query(`ALTER TABLE tuning_leases DROP CONSTRAINT IF EXISTS tuning_leases_state_check`);
      await db.query(`ALTER TABLE tuning_leases ADD CONSTRAINT tuning_leases_state_check CHECK (state IN ('active','stopping','quarantined','released','preempted'))`);
      await db.query(`ALTER TABLE tuning_branches DROP CONSTRAINT IF EXISTS tuning_branches_status_check`);
      await db.query(`ALTER TABLE tuning_branches ADD CONSTRAINT tuning_branches_status_check CHECK (status IN ('queued','idle','running','paused','paused_guardrail','quarantined','waiting_answer','signed','completed','cancelled'))`);
      await db.query(`
        CREATE TABLE IF NOT EXISTS tuning_codexweb_grants (
          id text PRIMARY KEY,
          workflow_id uuid NOT NULL REFERENCES tuning_workflows(id) ON DELETE CASCADE,
          scope_kind text NOT NULL CHECK (scope_kind IN ('branch','oversight')),
          scope_ref text NOT NULL,
          grantor_member_id text NOT NULL,
          agent_id text NOT NULL,
          agent_name text NOT NULL DEFAULT '',
          agent_kind text NOT NULL DEFAULT 'external',
          auth_mode text NOT NULL DEFAULT 'external_api_key',
          status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
          auth_verified boolean NOT NULL DEFAULT false,
          granted_at timestamptz NOT NULL DEFAULT now(),
          revoked_at timestamptz,
          revoked_by text,
          meta_json jsonb NOT NULL DEFAULT '{}'::jsonb
        )
      `);
      await db.query(`CREATE INDEX IF NOT EXISTS idx_tuning_grants_wf_scope ON tuning_codexweb_grants(workflow_id, scope_kind, scope_ref, status)`);
      await db.query(`CREATE INDEX IF NOT EXISTS idx_tuning_grants_agent ON tuning_codexweb_grants(agent_id, grantor_member_id, status)`);
      await db.query(`
        CREATE TABLE IF NOT EXISTS tuning_overseers (
          id text PRIMARY KEY,
          workflow_id uuid NOT NULL REFERENCES tuning_workflows(id) ON DELETE CASCADE,
          overseer_member_id text NOT NULL,
          invited_by text NOT NULL,
          scope text NOT NULL DEFAULT 'workflow',
          focus_areas_json jsonb NOT NULL DEFAULT '["plan_critique","efficiency_correction","evidence_audit","adversarial_test"]'::jsonb,
          status text NOT NULL DEFAULT 'pending_acceptance' CHECK (status IN ('pending_acceptance','active','declined','revoked')),
          agent_id text,
          agent_name text NOT NULL DEFAULT '',
          agent_kind text,
          harness text NOT NULL DEFAULT 'dsh',
          codexweb_grant_id text,
          session_id text,
          session_url text,
          last_review_at timestamptz,
          last_review_summary text NOT NULL DEFAULT '',
          last_review_receipt_json jsonb NOT NULL DEFAULT '{}'::jsonb,
          note text NOT NULL DEFAULT '',
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.query(`CREATE INDEX IF NOT EXISTS idx_tuning_overseers_wf ON tuning_overseers(workflow_id, status)`);
      await db.query(`
        CREATE TABLE IF NOT EXISTS tuning_oversight_findings (
          id text PRIMARY KEY,
          workflow_id uuid NOT NULL REFERENCES tuning_workflows(id) ON DELETE CASCADE,
          overseer_id text NOT NULL REFERENCES tuning_overseers(id) ON DELETE CASCADE,
          overseer_member_id text NOT NULL,
          objective_version integer NOT NULL DEFAULT 1,
          target_scope text NOT NULL DEFAULT 'workflow',
          category text NOT NULL CHECK (category IN ('plan_critique','efficiency_correction','evidence_audit','adversarial_test')),
          severity text NOT NULL CHECK (severity IN ('blocker','warning','advice')),
          title text NOT NULL,
          critique text NOT NULL,
          recommended_action text NOT NULL DEFAULT '',
          evidence_ref text NOT NULL DEFAULT '',
          status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved','dismissed')),
          lead_response text NOT NULL DEFAULT '',
          responded_by text,
          responded_at timestamptz,
          resolution_note text NOT NULL DEFAULT '',
          resolved_by text,
          resolved_at timestamptz,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.query(`CREATE INDEX IF NOT EXISTS idx_tuning_findings_wf_ver ON tuning_oversight_findings(workflow_id, objective_version, severity, status)`);
      await db.query(`ALTER TABLE tuning_overseers ADD COLUMN IF NOT EXISTS project_path text NOT NULL DEFAULT 'projects/推理框架优化'`);
      await db.query(`ALTER TABLE tuning_overseers ADD COLUMN IF NOT EXISTS skills_json jsonb NOT NULL DEFAULT '["agent-led-inference-tuner","inference-reproduction","inference-request-trace","inference-kb"]'::jsonb`);
      await db.query(`ALTER TABLE tuning_overseers ADD COLUMN IF NOT EXISTS auto_mode boolean NOT NULL DEFAULT true`);
      await db.query(`ALTER TABLE tuning_overseers ADD COLUMN IF NOT EXISTS max_auto_debate_rounds integer NOT NULL DEFAULT 3`);
      await db.query(`ALTER TABLE tuning_overseers ADD COLUMN IF NOT EXISTS auto_state_json jsonb NOT NULL DEFAULT '{}'::jsonb`);
      await db.query(`ALTER TABLE tuning_oversight_findings ADD COLUMN IF NOT EXISTS authored_by text NOT NULL DEFAULT 'human_override'`);
      await db.query(`ALTER TABLE tuning_oversight_findings ADD COLUMN IF NOT EXISTS resolved_mode text NOT NULL DEFAULT ''`);
      await db.query(`ALTER TABLE tuning_oversight_findings ADD COLUMN IF NOT EXISTS debate_rounds integer NOT NULL DEFAULT 0`);
      await db.query(`ALTER TABLE tuning_oversight_findings ADD COLUMN IF NOT EXISTS escalated_to_human boolean NOT NULL DEFAULT false`);
      await db.query(`ALTER TABLE tuning_oversight_findings ADD COLUMN IF NOT EXISTS source_dispatch_id text`);
      await db.query(`
        CREATE TABLE IF NOT EXISTS tuning_task_templates (
          id uuid PRIMARY KEY,
          name text NOT NULL,
          branch_key_prefix text NOT NULL DEFAULT 'mod',
          am_project_name text NOT NULL UNIQUE,
          project_path text NOT NULL,
          description text NOT NULL DEFAULT '',
          default_role text NOT NULL DEFAULT 'framework',
          default_track text NOT NULL DEFAULT 'track_fast',
          default_harness text NOT NULL DEFAULT 'dsh',
          default_llm_provider text NOT NULL DEFAULT '',
          default_llm_model text NOT NULL DEFAULT '',
          default_reasoning_effort text NOT NULL DEFAULT '',
          design_ready boolean NOT NULL DEFAULT true,
          skills_json jsonb NOT NULL DEFAULT '[]'::jsonb,
          skill_sources_json jsonb NOT NULL DEFAULT '[]'::jsonb,
          agents_md_text text NOT NULL DEFAULT '',
          created_by text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.query(`ALTER TABLE tuning_task_templates ADD COLUMN IF NOT EXISTS default_llm_provider text NOT NULL DEFAULT ''`);
      await db.query(`ALTER TABLE tuning_task_templates ADD COLUMN IF NOT EXISTS default_llm_model text NOT NULL DEFAULT ''`);
      await db.query(`ALTER TABLE tuning_task_templates ADD COLUMN IF NOT EXISTS default_reasoning_effort text NOT NULL DEFAULT ''`);
      await db.query(`
        CREATE TABLE IF NOT EXISTS tuning_preset_template_configs (
          preset_id text PRIMARY KEY,
          skills_json jsonb NOT NULL DEFAULT '[]'::jsonb,
          skill_sources_json jsonb NOT NULL DEFAULT '[]'::jsonb,
          agents_md_text text NOT NULL DEFAULT '',
          default_harness text NOT NULL DEFAULT 'dsh',
          default_llm_provider text NOT NULL DEFAULT '',
          default_llm_model text NOT NULL DEFAULT '',
          default_reasoning_effort text NOT NULL DEFAULT '',
          configured_by text NOT NULL,
          configured_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS parent_branch_key text`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS allow_split boolean NOT NULL DEFAULT false`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS max_splits integer NOT NULL DEFAULT 2`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS scope_contract text NOT NULL DEFAULT ''`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS termination_criteria text NOT NULL DEFAULT ''`);
      await db.query(`ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS backup_delegates_json jsonb NOT NULL DEFAULT '[]'::jsonb`);
      await db.query(`CREATE INDEX IF NOT EXISTS idx_tuning_branches_parent ON tuning_branches(workflow_id, parent_branch_key)`);
      await db.query(`ALTER TABLE tuning_waits ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'question'`);
      await db.query(`ALTER TABLE tuning_waits ADD COLUMN IF NOT EXISTS metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb`);
      await db.query(`ALTER TABLE tuning_codexweb_grants DROP CONSTRAINT IF EXISTS tuning_codexweb_grants_scope_kind_check`);
      await db.query(`ALTER TABLE tuning_codexweb_grants ADD CONSTRAINT tuning_codexweb_grants_scope_kind_check CHECK (scope_kind IN ('branch','oversight','backup_pool'))`);
    })().catch(err => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

function parseCardDie(card, idx) {
  const m = /(\d+)/.exec(String(card ?? ''));
  return m ? Number(m[1]) : idx;
}

function chipFromTags(tags = [], node = '', label = '') {
  const joined = [...(tags || []), node, label].join(' ');
  const m = /(910B[0-9A-Za-z-]*|910C|310P|H100|H200|A100|B200|RTX\s*\d+|CPU|AVX-?512|AVX2|X86_64|ARM64)/i.exec(joined);
  if (m) return m[1].replace(/\s+/g, '').toUpperCase();
  const cleanLabel = String(label || '').trim();
  return cleanLabel ? cleanLabel.slice(0, 24) : '未知';
}

export function buildSkillStepFlow({ role, track, skills = [], design_ready = false, status = 'running', objective_version = 1, branch_key = '', branch_epoch = 1 }) {
  const sk = Array.isArray(skills) && skills.length ? skills.map(String) : [];
  const has = (kw) => sk.some(s => s.toLowerCase().includes(kw));
  const now = new Date().toISOString();

  let template;
  if (role === 'master' || track === 'lead') {
    template = [
      { id: 'goal_decompose', title: '目标拆解与候选算力评估', skill: sk[0] || 'agent-led-inference-tuner' },
      { id: 'dual_dispatch', title: '多 Harness 分轨编排下发', skill: 'npu-resource-scheduler' },
      { id: 'live_coordinate', title: '在线进展监控与跨线协同', skill: sk[1] || 'inference-kb' },
      { id: 'gate_review', title: '门禁复核与豁免/签收决策', skill: 'megakernel-design' },
      { id: 'handoff_close', title: '独立验收交付与全量放卡', skill: 'task-management' },
    ];
  } else if (role === 'framework' || has('inference-tuner') || has('megakernel-integration')) {
    template = [
      { id: 'topo_baseline', title: '硬件拓扑核验与单次基线', skill: sk[0] || 'agent-led-inference-tuner' },
      { id: 'profile_bottleneck', title: '瓶颈画像与热点拆解', skill: has('inference-kb') ? 'inference-kb' : (sk[0] || 'agent-led-inference-tuner') },
      { id: 'param_op_plan', title: '引擎参数与算子协同方案', skill: has('megakernel-integration') ? 'megakernel-integration' : (sk[1] || 'agent-led-inference-tuner') },
      { id: 'concurrent_bench', title: '同口径并发压测与精度核验', skill: sk[0] || 'agent-led-inference-tuner' },
      { id: 'cleanup_release', title: '容器清理与共享算力释放', skill: 'npu-resource-scheduler' },
    ];
  } else if (has('flaggems')) {
    template = [
      { id: 'op_taskbook', title: '算子预研与官方 Shape 契约', skill: 'flaggems-code' },
      { id: 'ascendc_baseline', title: 'AscendC 原生基线对拍', skill: 'kernel-optimization' },
      { id: 'triton_dynamic', title: '动态 Shape Triton 内核优化', skill: 'kernel-engineering' },
      { id: 'ci_verify', title: '全量精度与本地 CI 验收', skill: 'flaggems-code' },
      { id: 'deliver_release', title: '实验入库与卡位归还', skill: 'operator-experiments' },
    ];
  } else if (track === 'track_fast') {
    template = [
      { id: 'math_rewrite', title: '融合边界与数学等价重写', skill: sk[0] || 'megakernel-optimization' },
      { id: 'ub_tiling', title: 'UB 片上缓存与分块原型', skill: sk[1] || 'ascend-programming' },
      { id: 'sandbox_golden', title: '单卡沙箱最小 Golden 对拍', skill: sk[0] || 'megakernel-optimization' },
      { id: 'micro_bench', title: '单卡 Micro-Bench 收益初判', skill: 'kernel-optimization' },
      { id: 'promote_or_prune', title: '升级正式线或收敛放卡', skill: 'megakernel-design' },
    ];
  } else {
    template = [
      { id: 'shape_contract', title: 'Shape 契约与任务书冻结', skill: 'kernel-shape-contract' },
      { id: 'design_ready_gate', title: '架构评审与 DESIGN_READY 门禁', skill: sk[0] || 'megakernel-design' },
      { id: 'dynamic_kernel', title: '动态分块内核与边界 Guard 实现', skill: has('kernel-engineering') ? 'kernel-engineering' : (sk[0] || 'megakernel-design') },
      { id: 'formal_acceptance', title: '全量 Golden 对拍与同场测速', skill: has('kernel-acceptance') ? 'kernel-acceptance' : (sk[1] || 'kernel-acceptance') },
      { id: 'partial_sign_release', title: '局部签收与共享算力释放', skill: 'operator-experiments' },
    ];
  }

  // J01 & J03 & J04: NEVER pre-mark any step as 'done' or 'running' without real execution evidence!
  return template.map((st, idx) => {
    let stepStatus = 'pending';
    if (status === 'queued' && st.id === 'design_ready_gate') {
      stepStatus = 'waiting';
    } else if (status === 'quarantined' && idx === 0) {
      stepStatus = 'blocked';
    }
    return {
      ...st,
      status: stepStatus,
      objective_version: Number(objective_version || 1),
      branch_key: branch_key || undefined,
      branch_epoch: Number(branch_epoch || 1),
      visits: 0,
      evidence: '',
      artifact_path: '',
      updated_at: now,
    };
  });
}

function defaultRuntimeContext(taskNumber, branch) {
  const proj = String(branch.project_path || AM_PROJECT_CATEGORIES.inference.path).replace(/\/+$/, '');
  const sessionProj = String(branch.session_project_path || branch.runtime_context_json?.session_project_path || proj).replace(/\/+$/, '');
  const taskSubdir = branch.task_subdir || branch.runtime_context_json?.task_subdir || null;
  const isAmSubdir = sessionProj !== proj && isAmCategoryPath(proj);
  const taskTag = taskNumber ? `TASK-${taskNumber}` : 'TASK-0';
  return {
    compute_resource_ref: branch.current_resource_node || '按需从候选共享算力池动态借用',
    ssh_entry_ref: 'AgentMesh 计算资源凭据库 / 受保护 SSH 入口（绝不注入明文密码）',
    remote_workdir: `/data1/am-tuning-dev/${taskTag.toLowerCase()}/${branch.branch_key}`,
    container_name: '',
    container_status: 'idle',
    container_port: null,
    active_pid: null,
    session_project_path: sessionProj,
    task_subdir: taskSubdir,
    am_category_project: isAmCategoryPath(proj) ? proj : null,
    local_result_md: isAmSubdir ? `${sessionProj}/result.md` : `${proj}/tasks/${taskTag}/result.md`,
    local_research_md: isAmSubdir ? `${sessionProj}/research.md` : `${proj}/tasks/${taskTag}/research.md`,
    checkpoint_file: `.am-handoff/${taskTag}-${branch.branch_key}-handoff.json`,
    intermediate_artifacts: [],
  };
}

function advanceStepFlow(existingSteps, branch, {
  stepId,
  status,
  evidence,
  artifactPath,
  objectiveVersion = 1,
  skillNodeId,
  skillSha256,
  source = 'milestone',
  eventId,
  visits,
  title,
  skipReason,
  admittedOverride,
  reuseFromVersion,
  reuseJustification,
} = {}) {
  const now = new Date().toISOString();
  const branchAdmitted = admittedOverride !== undefined
    ? Boolean(admittedOverride)
    : !(
        branch.status === 'queued'
        || branch.runtime_context_json?.never_started === true
        || (branch.track === 'track_formal' && branch.design_ready !== true)
      );
  const designReadyAtReport = admittedOverride !== undefined ? true : Boolean(branch.design_ready);
  const branchStatusAtReport = String(branch.status || '');
  const base = Array.isArray(existingSteps) && existingSteps.length
    ? existingSteps.map(s => ({ ...s }))
    : buildSkillStepFlow({
        role: branch.role,
        track: branch.track,
        skills: branch.skills_json,
        design_ready: branch.design_ready,
        status: branch.status,
        objective_version: objectiveVersion,
        branch_key: branch.branch_key,
        branch_epoch: branch.epoch,
      });

  const targetId = String(stepId || skillNodeId || '').trim();
  if (targetId) {
    let matchedIdx = -1;
    for (let i = 0; i < base.length; i++) {
      if (base[i].id === targetId || (skillNodeId && base[i].skill_node_id === skillNodeId)) {
        matchedIdx = i;
        const prevObjVer = Number(base[i].objective_version || 1);
        const nextObjVer = Number(objectiveVersion || prevObjVer || 1);
        const objChanged = nextObjVer !== prevObjVer;
        const prevUnadmitted = base[i].branch_admitted === false
          || base[i].evidence_admitted === false
          || base[i].branch_status_at_report === 'queued'
          || (branch.track === 'track_formal' && base[i].design_ready_at_report === false && base[i].id !== 'design_ready_gate');
        const crossedAdmitBoundary = prevUnadmitted && branchAdmitted;
        const prevVisits = (objChanged || crossedAdmitBoundary) ? 0 : (Number.isSafeInteger(base[i].visits) ? base[i].visits : 0);
        const prevStatus = (objChanged || crossedAdmitBoundary) ? 'pending' : String(base[i].status || 'pending');
        const prevEventId = (objChanged || crossedAdmitBoundary) ? '' : String(base[i].event_id || '');
        const nextStatus = status || base[i].status;
        if (objChanged) {
          const prevEv = String(base[i].evidence || '');
          const prevArt = String(base[i].artifact_path || '');
          if (prevEv || prevArt) {
            const history = Array.isArray(base[i].previous_versions) ? base[i].previous_versions.slice(-9) : [];
            history.push({
              objective_version: prevObjVer,
              branch_epoch: Number(base[i].evidence_branch_epoch ?? base[i].branch_epoch ?? 1),
              branch_admitted: base[i].evidence_admitted ?? base[i].branch_admitted ?? true,
              status: base[i].status,
              evidence: prevEv,
              artifact_path: prevArt,
              updated_at: base[i].updated_at || now,
            });
            base[i].previous_versions = history;
          }
          // K04 & L06: NEVER restamp old objective_version's evidence or artifact_path into a new objective version!
          base[i].evidence = '';
          base[i].artifact_path = '';
          base[i].evidence_admitted = false;
          base[i].evidence_objective_version = null;
          base[i].evidence_branch_epoch = null;
          delete base[i].event_id;
          delete base[i].reused_from;
          if (reuseFromVersion != null && String(reuseJustification || '').trim().length >= 6 && (prevEv || prevArt) && !prevUnadmitted) {
            base[i].reused_from = {
              origin_objective_version: prevObjVer,
              evidence: prevEv,
              artifact_path: prevArt,
              justification: String(reuseJustification).trim().slice(0, 240),
              reused_at: now,
            };
            base[i].evidence_admitted = branchAdmitted;
            base[i].evidence_objective_version = nextObjVer;
            base[i].evidence_branch_epoch = Number(branch.epoch || 1);
          }
        } else if (crossedAdmitBoundary) {
          // L06: NEVER launder pre-start/queued draft evidence into admitted evidence via running -> done!
          const prevEv = String(base[i].evidence || '');
          const prevArt = String(base[i].artifact_path || '');
          if (prevEv || prevArt) {
            const drafts = Array.isArray(base[i].pre_start_drafts) ? base[i].pre_start_drafts.slice(-9) : [];
            drafts.push({
              objective_version: prevObjVer,
              branch_epoch: Number(base[i].evidence_branch_epoch ?? base[i].branch_epoch ?? 1),
              branch_status: base[i].branch_status_at_report || 'queued',
              evidence: prevEv,
              artifact_path: prevArt,
              archived_at: now,
            });
            base[i].pre_start_drafts = drafts;
          }
          base[i].evidence = '';
          base[i].artifact_path = '';
          base[i].evidence_admitted = false;
          base[i].evidence_objective_version = null;
          base[i].evidence_branch_epoch = null;
          delete base[i].event_id;
        }
        base[i].status = nextStatus;
        base[i].objective_version = nextObjVer;
        base[i].branch_key = branch.branch_key;
        base[i].branch_epoch = Number(branch.epoch || 1);
        base[i].branch_admitted = branchAdmitted;
        base[i].design_ready_at_report = designReadyAtReport;
        base[i].branch_status_at_report = branchStatusAtReport;
        base[i].source = source || base[i].source || 'milestone';
        base[i].reported_at = now;
        if (eventId) base[i].event_id = String(eventId);
        if (skillNodeId) base[i].skill_node_id = String(skillNodeId);
        if (skillSha256) base[i].skill_sha256 = String(skillSha256);
        if (title) base[i].title = String(title).slice(0, 120);
        if (skipReason) base[i].skip_reason = String(skipReason).slice(0, 240);
        const hasFreshEvidence = (evidence !== undefined && evidence !== '') || (artifactPath !== undefined && artifactPath !== '');
        if (evidence !== undefined && evidence !== '') base[i].evidence = String(evidence).slice(0, 320);
        if (artifactPath !== undefined && artifactPath !== '') base[i].artifact_path = String(artifactPath).slice(0, 260);
        if (hasFreshEvidence) {
          base[i].evidence_admitted = branchAdmitted;
          base[i].evidence_objective_version = nextObjVer;
          base[i].evidence_branch_epoch = Number(branch.epoch || 1);
        }
        if (Number.isSafeInteger(visits) && visits >= 0) {
          base[i].visits = visits;
        } else if (nextStatus === 'skipped') {
          base[i].visits = prevVisits;
        } else if (nextStatus === 'running') {
          // M-2: Same in-flight running step does not double-count; genuine re-entry (from pending/done/blocked/waiting or new event_id) increments by 1.
          if (prevStatus === 'running' && (!eventId || String(eventId) === prevEventId)) {
            base[i].visits = Math.max(1, prevVisits);
          } else {
            base[i].visits = prevVisits + 1;
          }
        } else if (nextStatus === 'done') {
          // M-2: Finishing an already-running execution MUST NOT double-count ([running, done] => [1, 1])!
          if (prevStatus === 'running') {
            base[i].visits = Math.max(1, prevVisits);
          } else if (prevStatus === 'done' && eventId && String(eventId) === prevEventId) {
            base[i].visits = Math.max(1, prevVisits);
          } else {
            base[i].visits = prevVisits + 1;
          }
        }
        base[i].updated_at = now;
      }
    }
    // J03: If caller supplied a direct stable SKILL.md node ID or custom step ID not in the legacy 5-step template, append it cleanly!
    if (matchedIdx < 0) {
      const nextStatus = status || 'done';
      const hasNewEv = Boolean(evidence || artifactPath);
      base.push({
        id: targetId,
        title: String(title || targetId).slice(0, 120),
        skill: (Array.isArray(branch.skills_json) && branch.skills_json[0]) || branch.skill_ref || '',
        status: nextStatus,
        objective_version: Number(objectiveVersion || 1),
        branch_key: branch.branch_key,
        branch_epoch: Number(branch.epoch || 1),
        branch_admitted: branchAdmitted,
        design_ready_at_report: designReadyAtReport,
        branch_status_at_report: branchStatusAtReport,
        evidence_admitted: hasNewEv ? branchAdmitted : false,
        evidence_objective_version: hasNewEv ? Number(objectiveVersion || 1) : null,
        evidence_branch_epoch: hasNewEv ? Number(branch.epoch || 1) : null,
        skill_node_id: skillNodeId ? String(skillNodeId) : (targetId.startsWith('n_') ? targetId : undefined),
        skill_sha256: skillSha256 ? String(skillSha256) : undefined,
        source: source || 'milestone',
        event_id: eventId ? String(eventId) : undefined,
        reported_at: now,
        visits: Number.isSafeInteger(visits) && visits >= 0 ? visits : (nextStatus === 'skipped' ? 0 : 1),
        evidence: evidence ? String(evidence).slice(0, 320) : '',
        artifact_path: artifactPath ? String(artifactPath).slice(0, 260) : '',
        ...(skipReason ? { skip_reason: String(skipReason).slice(0, 240) } : {}),
        updated_at: now,
      });
    }
    // J01 & J03 & J06: NEVER auto-promote the next pending step to 'running' purely because a prior step finished!
  }
  return base;
}

export const HANDOFF_REASON_PRESETS = {
  bottleneck_breakthrough: {
    code: 'bottleneck_breakthrough',
    label: '遇到瓶颈寻求突破（防污染轻交接）',
    context_policy: 'clean_breakthrough',
    default_reason: '遇到瓶颈寻求突破（仅交接目标、客观最优进展与可运行现场，剥离旧会话推理上下文防思维定势污染）',
  },
  quota_exhausted: {
    code: 'quota_exhausted',
    label: '旧 Agent 额度耗尽 / 限流接力',
    context_policy: 'full_continuation',
    default_reason: '旧 Agent 额度耗尽或触发限流，完整交接断点与上下文无感续跑',
  },
  capability_upgrade: {
    code: 'capability_upgrade',
    label: '升级更强模型 / 提高思考强度',
    context_policy: 'full_continuation',
    default_reason: '切换更强模型或更高思考强度，保留完整进展继续攻坚',
  },
  second_opinion_review: {
    code: 'second_opinion_review',
    label: '换模型交叉复核 / 排障诊断',
    context_policy: 'diagnostic_cross_check',
    default_reason: '换模型独立复核前任结论与排查异常（保留客观产物与关键事件，独立验证结论可靠性）',
  },
  manual_switch: {
    code: 'manual_switch',
    label: '手动切换（标准交接）',
    context_policy: 'standard_continuation',
    default_reason: '手动切换 Harness / 模型，标准交接续跑',
  },
};

function resolveHandoffPolicy(reasonCode, customReason, explicitPolicy) {
  const validCode = HANDOFF_REASON_PRESETS[reasonCode] ? reasonCode : 'manual_switch';
  const preset = HANDOFF_REASON_PRESETS[validCode];
  const allowedPolicies = new Set(['clean_breakthrough', 'full_continuation', 'diagnostic_cross_check', 'standard_continuation']);
  const contextPolicy = explicitPolicy && allowedPolicies.has(explicitPolicy) ? explicitPolicy : preset.context_policy;
  const note = String(customReason || '').trim();
  const reasonText = note
    ? (validCode === 'manual_switch' ? note : `${preset.label}：${note}`)
    : preset.default_reason;
  return {
    reasonCode: validCode,
    presetLabel: preset.label,
    contextPolicy,
    reasonText: reasonText.slice(0, 400),
  };
}

function buildHandoffCapsule(workflow, taskNumber, branch, {
  toHarness,
  reason,
  reasonCode = 'manual_switch',
  contextPolicy = null,
  targetProvider = '',
  targetModel = '',
  targetEffort = '',
  preserveLease,
  recentEvents = [],
}) {
  const fromHarness = branch.harness || 'dsh';
  const resolved = resolveHandoffPolicy(reasonCode, '', contextPolicy);
  const policy = resolved.contextPolicy;
  const isCleanBreakthrough = policy === 'clean_breakthrough';
  const isDiagnostic = policy === 'diagnostic_cross_check';
  const taskTag = `TASK-${taskNumber ?? workflow.task_number ?? '?'}`;
  const rt = { ...defaultRuntimeContext(taskNumber ?? workflow.task_number, branch), ...(branch.runtime_context_json || {}) };
  const checkpointFile = `.am-handoff/${taskTag}-${branch.branch_key}-handoff.json`;
  rt.checkpoint_file = checkpointFile;

  const steps = Array.isArray(branch.step_flow_json) && branch.step_flow_json.length
    ? branch.step_flow_json
    : buildSkillStepFlow({ role: branch.role, track: branch.track, skills: branch.skills_json, design_ready: branch.design_ready, status: branch.status });
  const doneSteps = steps.filter(s => s.status === 'done').map(s => (
    isCleanBreakthrough
      ? { id: s.id, title: s.title, skill: s.skill }
      : { id: s.id, title: s.title, skill: s.skill, evidence: s.evidence, artifact_path: s.artifact_path }
  ));
  const activeStep = steps.find(s => s.status === 'running')
    || steps.find(s => s.status === 'waiting' || s.status === 'blocked')
    || steps.find(s => s.status === 'pending')
    || steps[steps.length - 1];
  const pendingSteps = steps.filter(s => s.status === 'pending' && s.id !== activeStep?.id).map(s => ({ id: s.id, title: s.title, skill: s.skill }));

  const skills = Array.isArray(branch.skills_json) && branch.skills_json.length ? branch.skills_json : [branch.skill_ref];
  const strippedFields = isCleanBreakthrough
    ? ['last_summary', 'recent_events', 'from_session_id', 'step_evidence_notes', 'local_research_md']
    : (isDiagnostic ? ['from_session_id'] : []);
  const capsule = {
    schema: 'am-handoff-v1',
    handoff_id: randomUUID(),
    created_at: new Date().toISOString(),
    task_number: Number(taskNumber ?? workflow.task_number ?? 0),
    workflow_id: workflow.id,
    workflow_title: workflow.title,
    model_name: workflow.model_name,
    framework_name: workflow.framework_name,
    branch_key: branch.branch_key,
    branch_title: branch.title,
    role: branch.role,
    track: branch.track,
    from_harness: fromHarness,
    to_harness: toHarness,
    from_llm_model: branch.llm_model || '',
    from_reasoning_effort: branch.reasoning_effort || '',
    target_llm_provider: targetProvider || '',
    target_llm_model: targetModel || '',
    target_reasoning_effort: targetEffort || '',
    from_session_id: (isCleanBreakthrough || isDiagnostic) ? null : (branch.session_id || null),
    from_session_url: null, // Machine handoff needs the checkpoint, never an interactive browser link.
    from_tokens_used: Number(branch.tokens_used || 0),
    reason_code: resolved.reasonCode,
    context_policy: policy,
    omitted_for_anti_contamination: isCleanBreakthrough,
    stripped_fields: strippedFields,
    ...(isCleanBreakthrough ? {
      anti_contamination_note: '为防止旧 Agent 陷入局部最优的思路惯性与冗长失败日志污染新会话，本交接胶囊已主动剥离旧会话摘要、历史事件流及旧会话ID，仅保留任务总目标、客观最优指标与可运行现场。',
    } : {}),
    reason,
    preserve_lease: Boolean(preserveLease),
    objective_version: workflow.objective_version,
    objective: workflow.objective_json || {},
    current_best: workflow.current_best_json || {},
    project_path: branch.project_path,
    skills,
    agents_preset_mode: branch.agents_preset_mode || 'overlay',
    compute: {
      current_resource_node: branch.current_resource_node || null,
      allocated_dies: branch.dies_json || [],
      compute_resource_ref: rt.compute_resource_ref,
      ssh_entry_ref: rt.ssh_entry_ref,
      remote_workdir: rt.remote_workdir,
      container_name: rt.container_name || null,
      container_status: rt.container_status || 'idle',
      container_port: rt.container_port ?? null,
      active_pid: rt.active_pid ?? null,
    },
    workspace_files: {
      local_result_md: rt.local_result_md,
      local_research_md: isCleanBreakthrough ? null : rt.local_research_md,
      checkpoint_file: checkpointFile,
      intermediate_artifacts: Array.isArray(rt.intermediate_artifacts) ? rt.intermediate_artifacts : [],
    },
    skill_step_cursor: {
      done_steps: doneSteps,
      active_step: activeStep
        ? (isCleanBreakthrough
          ? { id: activeStep.id, title: activeStep.title, skill: activeStep.skill, status: activeStep.status }
          : { id: activeStep.id, title: activeStep.title, skill: activeStep.skill, status: activeStep.status, evidence: activeStep.evidence })
        : null,
      pending_steps: pendingSteps,
    },
    last_summary: isCleanBreakthrough ? '' : (branch.last_summary || ''),
    ...(isDiagnostic ? { prior_agent_claim_unverified: (branch.last_summary || '').slice(0, 400) } : {}),
    recent_events: isCleanBreakthrough ? [] : recentEvents.slice(0, 6).map(e => ({ kind: e.kind, title: e.title, ts: e.created_at })),
  };

  const artifactsList = capsule.workspace_files.intermediate_artifacts.length
    ? capsule.workspace_files.intermediate_artifacts.map(a => `  - ${a.path} (${a.kind || 'artifact'}): ${a.summary || ''}`).join('\n')
    : '  - 暂无登记的额外中间文件（请核查 local_result_md 与 remote_workdir）';

  const modelSpecLine = (targetModel || targetEffort)
    ? `目标执行模型：${targetModel || 'Harness 默认'}${targetEffort ? ` · 思考强度=${targetEffort}` : ''}`
    : '';
  const obj = workflow.objective_json || {};
  const goalSummaryLine = String(obj.goal_prompt || '').trim()
    ? String(obj.goal_prompt).trim().slice(0, 500)
    : `TTFT<=${obj.ttft_ms ?? '-'}ms, TPOT<=${obj.tpot_ms ?? '-'}ms, TPS>=${obj.throughput_tps ?? '-'}, 精度=${obj.accuracy_gate || 'Golden无回退'}`;
  const best = workflow.current_best_json || {};
  const bestSummaryLine = best.ttft_ms != null || best.tpot_ms != null || best.throughput_tps != null
    ? `TTFT=${best.ttft_ms ?? '-'}ms · TPOT=${best.tpot_ms ?? '-'}ms · TPS=${best.throughput_tps ?? '-'} tok/s · 精度=${best.accuracy_ok === true ? '通过' : best.accuracy_ok === false ? '未通过' : '待验证'}`
    : '尚无已验证的量化最优指标';

  const handoffPrompt = isCleanBreakthrough
    ? [
        `[AM·${taskTag} · 跨 Harness 突破式轻交接 (${fromHarness.toUpperCase()} → ${toHarness.toUpperCase()} · 防旧上下文污染)]`,
        `切换策略：遇到瓶颈寻求突破（context_policy=clean_breakthrough，已主动剥离上一任推理记录与历史对话上下文）`,
        ...(modelSpecLine ? [modelSpecLine] : []),
        `分支：${branch.branch_key} (${branch.title}) · 目录：${branch.project_path} · 绑定 Skills：[${skills.join(', ')}]`,
        `交接胶囊文件（已写入当前工作区）：${checkpointFile}`,
        `1) 任务总目标 (v${workflow.objective_version})：${goalSummaryLine}`,
        `2) 当前客观最优进展：${bestSummaryLine}`,
        `3) 可运行现场与算力句柄（${preserveLease ? '已保留现有算力与容器，可直接续跑' : '原租约已释放，按需动态借卡'}）：`,
        `   - 算力引用：${capsule.compute.compute_resource_ref} | 分配卡位：${capsule.compute.allocated_dies.length ? capsule.compute.allocated_dies.map(d => `${d.server}:Die${d.die}`).join(', ') : '未占卡'}`,
        `   - 认证方式：${capsule.compute.ssh_entry_ref}`,
        `   - 远端目录：${capsule.compute.remote_workdir} | 容器：${capsule.compute.container_name || '无'} (${capsule.compute.container_status}${capsule.compute.container_port ? ` :${capsule.compute.container_port}` : ''}${capsule.compute.active_pid ? ` PID=${capsule.compute.active_pid}` : ''})`,
        `4) 客观进展文件与产物（不含旧会话主观推理日志）：`,
        `   - result.md：${capsule.workspace_files.local_result_md}`,
        artifactsList,
        `   - 已完成大阶段：${doneSteps.map(s => s.title).join(' → ') || '尚无'} | 当前阶段：${activeStep?.title || '自主探索突破'}`,
        `★ 防污染突破要求：上一任在该方向遇到瓶颈，系统刻意未向你注入旧会话的尝试细节和报错推理链，避免思维惯性污染你的判断。请从第一性原理出发，直接基于总目标、客观最优基线和现场可运行环境，大胆跳出原有局部方案，提出并验证真正能突破目标瓶颈的新路径！`,
        `首轮确认：请读取轻交接胶囊 ${checkpointFile}，用简洁中文（200字内）确认你已接管目标与运行现场，并给出你独立构思的全新突破假设与第一步动作（首轮仅输出文字确认，不要调用交互式提问工具、不要修改基线 AGENTS.md/SKILL.md）。`,
      ].join('\n')
    : isDiagnostic
      ? [
          `[AM·${taskTag} · 跨 Harness 独立复核与排障交接 (${fromHarness.toUpperCase()} → ${toHarness.toUpperCase()})]`,
          `切换策略：换模型交叉复核/排障诊断（context_policy=diagnostic_cross_check）`,
          ...(modelSpecLine ? [modelSpecLine] : []),
          `交接原因：${reason}`,
          `分支：${branch.branch_key} (${branch.title}) · 目录：${branch.project_path} · 绑定 Skills：[${skills.join(', ')}]`,
          `交接胶囊文件：${checkpointFile}`,
          `1) 任务总目标 (v${workflow.objective_version})：${goalSummaryLine}`,
          `2) 当前登记最优：${bestSummaryLine}`,
          `3) 运行现场：算力 ${capsule.compute.compute_resource_ref} | 远端目录 ${capsule.compute.remote_workdir} | 容器 ${capsule.compute.container_name || '无'} (${capsule.compute.container_status})`,
          `4) 客观产物与待核查记录：result.md=${capsule.workspace_files.local_result_md} | research.md=${capsule.workspace_files.local_research_md}`,
          artifactsList,
          `5) 前任声称结论（未经你独立复核，请勿轻信）：${(branch.last_summary || '无').slice(0, 260)}`,
          `首轮确认：请读取交接胶囊 ${checkpointFile}，用简洁中文（200字内）指出你准备重点交叉核验或排障的客观疑点与验证计划（首轮仅输出文字确认，不要修改基线 AGENTS.md/SKILL.md）。`,
        ].join('\n')
      : [
          `[AM·${taskTag} · 跨 Harness 无感交接续跑 (${fromHarness.toUpperCase()} → ${toHarness.toUpperCase()})]`,
          `交接原因：${reason}`,
          ...(modelSpecLine ? [modelSpecLine] : []),
          `分支：${branch.branch_key} (${branch.title}) · 目录：${branch.project_path} · 绑定 Skills：[${skills.join(', ')}]`,
          `交接胶囊文件（已写入当前工作区）：${checkpointFile}`,
          `1) 算力与运行态（${preserveLease ? '已完整保留，未中止容器与卡位租约' : '已释放原租约，按需重新借卡'}）：`,
          `   - 算力引用：${capsule.compute.compute_resource_ref} | 分配卡位：${capsule.compute.allocated_dies.length ? capsule.compute.allocated_dies.map(d => `${d.server}:Die${d.die}`).join(', ') : '未占卡'}`,
          `   - 认证方式：${capsule.compute.ssh_entry_ref}`,
          `   - 远端目录：${capsule.compute.remote_workdir} | 容器：${capsule.compute.container_name || '无'} (${capsule.compute.container_status}${capsule.compute.container_port ? ` :${capsule.compute.container_port}` : ''}${capsule.compute.active_pid ? ` PID=${capsule.compute.active_pid}` : ''})`,
          `2) 历史记录与中间态产物（请优先复用，勿重跑已完成阶段）：`,
          `   - result.md：${capsule.workspace_files.local_result_md}`,
          `   - research.md：${capsule.workspace_files.local_research_md}`,
          artifactsList,
          `3) Skill 流程断点游标：`,
          `   - 已完成步骤 (${doneSteps.length})：${doneSteps.map(s => s.title).join(' → ') || '无'}`,
          `   - ★ 当前接续步骤：${activeStep ? `${activeStep.title} [Skill: ${activeStep.skill}]` : '继续当前阶段'}`,
          `   - 后续待办：${pendingSteps.map(s => s.title).join(' → ') || '收尾验收'}`,
          `4) 上一任会话 (${fromHarness.toUpperCase()} · ${branch.session_id || '无会话ID'}) 最后进展：${(branch.last_summary || '').slice(0, 260)}`,
          `首轮无感交接确认：请优先读取本地交接胶囊 ${checkpointFile}，直接用简洁中文文字（200字内）确认你已接管上述算力引用/远端容器/中间产物与 Skill 断点，并给出从「${activeStep?.title || '当前步骤'}」继续执行的下一步动作（首轮仅输出文字确认，不要调用交互式提问工具、不要发起外部 SSH、不要修改基线 AGENTS.md/SKILL.md）。`,
        ].join('\n');

  return { capsule, runtimeContext: rt, handoffPrompt, resolvedPolicy: resolved };
}

async function appendResourceHistory(cx, workflowId, entry) {
  const stamped = { ts: new Date().toISOString(), ...entry };
  await cx.query(
    `UPDATE tuning_workflows
     SET resource_history_json = COALESCE(resource_history_json, '[]'::jsonb) || $2::jsonb,
         updated_at = now()
     WHERE id=$1`,
    [workflowId, JSON.stringify([stamped])],
  );
  return stamped;
}

export const dieSchema = z.object({
  server: z.string().trim().min(1).max(64),
  die: z.number().int().min(0).max(127),
}).strict();

export function computeRemoteStorageRoot(taskNumber, title = '', leadMemberId = 'lead') {
  const numPart = taskNumber != null && String(taskNumber).trim() !== '' ? String(taskNumber).trim() : '<任务号>';
  const asciiTokens = String(title || '').match(/[A-Za-z0-9][A-Za-z0-9._-]*/g) || [];
  const rawSlug = asciiTokens.join('-').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 42);
  const titleSlug = rawSlug || 'task';
  const leadSlug = String(leadMemberId || 'lead').toLowerCase().replace(/[^a-z0-9_-]+/g, '').slice(0, 28) || 'lead';
  return `/data/tiankuan/AM-TASK-${numPart}-${titleSlug}-${leadSlug}`;
}

export function buildDefaultOrchestrationRules({ taskNumber = null, title = '', leadMemberId = 'lead', remoteStorageRoot = '' } = {}) {
  const storageRoot = String(remoteStorageRoot || '').trim() || computeRemoteStorageRoot(taskNumber, title, leadMemberId);
  return [
    '1. 【最高原则：目标驱动的自主工程修复能力（拒绝死板规则与遇障即停）】',
    '   - **唯一刚性红线（仅 4 条）**：(1) 严禁干扰他人正在运行真实高算力计算的卡/容器；(2) 严禁泄露明文凭据或密钥；(3) 产物规范落盘至本任务专属隔离目录、不污染公共环境；(4) 严禁伪造或跨口径混比测量数据。',
    '   - **红线之外，规则是工程护栏而非死板的「行/不行」二元流程图！** AM 派发的所有主控与子任务均为纯托管自主工程智能体，遇到任何未预见的环境、容器、权限、依赖、编译、网络、框架、算子、精度、配置或脚本故障时，**必须像资深系统工程师一样主动定位根因并亲手修复或创造性绕行**，绝不允许以「规则里没写」「第一种办法失败」为由停滞卡死或机械复读报错！',
    '   - **通用四步自主排障自愈闭环（适用于任何未知问题，绝不仅限于单一场景）**：',
    '     (a) **一手取证**：读完整 stderr、内核/系统日志、依赖版本与现场配置，绝不靠猜测或旧记忆下断言；',
    '     (b) **正常样本 Diff**：凡同机或同池存在能正常工作的容器、进程、环境或基线，先 `inspect`/对比差异，用最小对照实验锁定决定性变量；',
    '     (c) **主动修复与多路径绕行**：改配置、调容器参数、打源码补丁、建隔离依赖、换镜像/工具链、拆不占卡/少卡子任务先推进离线分析与编译打包，绝不把整条协作链堵死在单点；',
    '     (d) **强制换假设（禁止机械复读）**：同一假设或同一套命令失败 ≥ 2 次后，**严禁**原样换机器或换参数复读——必须推翻当前假设、切换**本质不同**的维度排查，或由主控派洁净上下文分片独立破局。',
    '   - **人工确认仅作最后底线（非逃避出口）**：工程/技术/环境/容器/依赖/代码类故障一律自主修复，严禁试一两次不行就甩给人工，也严禁在 CodexWeb 对话里口头干等人工。仅当穷尽 ≥ 2 种本质不同修复/绕行方案后，确属物理无可用机、外部私有账号权限或需求目标拍板等绝对无法自主越过的外部边界时，主控才调用 `tuning_ask(from_branch="lead", to_branch="human", kind="escalation", attempted_fixes=[...], question="...")` 附齐已试方案与原始证据挂起等待负责人确认（同时系统设有 3 轮渐进式破局唤醒后的防空转熔断安全网，绝不会无限空烧 Token）。',
    '2. 【算力池自主择优调度与环境自愈（实测为准，不自设门槛）】',
    '   - 候选算力池全部机器均已授权自由切机、择优调度，实机可用性以现场 `npu-smi` / 设备实测为准，**严禁自设不存在的集群级苛刻门槛**（如以缺少集群独占授权、缺少外部回收守护、旧池锁或台账策略为由拒跑真实空闲机）。',
    '   - 区分真实计算 vs 恶意占卡/空占：仅他人正在运行真实高算力推理/训练的卡位严格避让；若某节点仅有 0 号 Die（或极个别 Die）被无计算空转/`warm`/`sleep` 进程占位、其余卡空闲，可直接投入使用。',
    '   - 容器/设备/驱动报错自主修复示范（举一反三，覆盖 910C/910B/CUDA/Hygon/MetaX 等各类环境）：遇到设备不可见、权限或命名空间冲突（例如昇腾 910C 常见的 `uda_occupy_dev_by_ns` / `507899` / `device_count=0`，通常因缺少 `--privileged` + `--cgroupns=host` + 显式 `/dev/davinci*` 与驱动只读挂载导致与宿主 `access_ns` 冲突），应立即对照同机正常容器 `docker inspect` 找出差异、补齐关键参数并做最小验证自愈；遇到其他未知报错一律按第 1 条四步闭环自主排查修复，严禁未做根因修复就直接拉黑机器。',
    '3. 【算力机规范数据落盘（隔离可追溯）】',
    `   - 主控与所有子任务在远端算力机产生的一切中间文件、测试数据、编译产物、镜像导出、复现脚本、Profile 与日志，统一落盘至：\`${storageRoot}/\`。`,
    `   - 按子任务隔离建子目录（如 \`${storageRoot}/lead/\`、\`${storageRoot}/fw-main/\`、\`${storageRoot}/fw-main-s1/\`），内部分类存放 \`logs/\`、\`artifacts/\`、\`build/\`、\`repro/\`、\`images/\`；严禁散落写入 \`/tmp\`、\`/root\`、宿主机公共目录或其他任务目录。`,
    '4. 【主控积极破局编排 + 少卡/零卡优先动态分裂 + 防互踩及时剪枝】',
    '   - 主控 `lead` 是**积极的技术总监与破局统筹者**（不亲自抢子任务实机编码/跑卡活，也**绝不做被动传话筒**）：当子任务报错或连续无进展时，主控必须**主动质疑其前提假设**、要求对照一手日志与正常样本、指令切换到本质不同的修复方向，必要时通过 `tuning_split_branch` 派发全新洁净上下文分片独立攻关破局。',
    '   - 择优开跑与优先分裂少卡/零卡任务：需要并行提速或整机暂忙时，优先把不占卡任务（源码分析、离线审计、编译打包、日志复算、方案与补丁设计）或仅需 4-Die / 8-Die 的轻量任务（算子单测、子图验证、micro-bench）分裂并发推进，把稀缺完整整机留给整模服务压测。',
    '   - 每个分裂子任务必须定义正交独占范围（`scope_contract`）与明确终止条件（`termination_criteria`），禁止重复干活与互抢同卡；达成条件、被替代或无收益时主控调用 `tuning_terminate_branch` 及时剪枝省 Token。**严禁剪枝终止最后一个主干执行分支**。',
    '   - 子任务容器若受网络/私有仓/镜像拉取限制，立即调用 `tuning_ask(kind="resource_fetch"|"network_blocked", to_branch="lead")` 请主控代取回传，绝不空转卡死。',
    '5. 【规范 7 段 Markdown 汇报格式、主控必报检查点与全自主收尾】',
    '   - 严禁编造或跨口径混比指标。主控 `lead` 每完成阶段调度汇总/关键裁决、以及各子任务每完成一轮诊断/实测/优化，**必须调用 `tuning_report_milestone` 上报进展**（自动同步至「整体进展汇报」与原生 `团队任务 > TASK-N > 进展`）。',
    '   - 汇报正文采用规范 Markdown 结构，清晰呈现以下 7 项核心信息：',
    '     1. `### 📊 最新测量数据与进展`（用 Markdown 表格按口径/并发/档位列出 TTFT / TPOT / 吞吐 / 精度等实测值）',
    '     2. `### 📈 相比上一轮的变化与提升`（相对基线与上一轮的量化差值与百分比，无提升或回退亦须如实标注）',
    '     3. `### 🎯 距离总目标差距`（逐项列出已达标项与剩余缺口）',
    '     4. `### 🖥️ 当前算力机位与落盘路径`（明确当前所落算力机节点、占用卡位/容器及 `' + storageRoot + '/<branch_key>/` 落盘位置）',
    '     5. `### 🔍 根因定位与关键发现`（核心瓶颈剖析、报错根因、已排除假设与自愈修复记录）',
    '     6. `### 📦 证据与复现材料清单`（列出日志、审计 JSON、代码补丁/commit、启动与压测脚本、镜像及校验和路径）',
    '     7. `### ➡️ 下一步计划与风险/阻塞`（下一步分工动作、预期收益与当前风险/阻塞）',
    '   - 达标后在统一落盘目录下由主控与执行分支自动完成独立复现包、完整性核验与 1–2 轮收益稳定性复测，并通过 MCP `tuning_closeout_complete` 自动回填收尾交付件（严禁等待人工手工填表）；提交后系统自动唤起独立监管 Agent 开展 A2A 对抗验收核查，最终仅需人工审阅成果数据、文档与复现结论并一键验收。',
  ].join('\n');
}

export function resolveWorkflowRules(workflow, taskNumber = null) {
  const obj = workflow?.objective_json && typeof workflow.objective_json === 'object' ? workflow.objective_json : {};
  const tNum = taskNumber ?? workflow?.task_number ?? null;
  const leadId = workflow?.created_by || 'lead';
  const defaultRoot = computeRemoteStorageRoot(tNum, workflow?.title || '', leadId);
  const storageRoot = String(obj.remote_storage_root || '').trim() || defaultRoot;
  const defaultRules = buildDefaultOrchestrationRules({
    taskNumber: tNum,
    title: workflow?.title || '',
    leadMemberId: leadId,
    remoteStorageRoot: storageRoot,
  });
  const storedRules = String(obj.orchestration_rules || '').trim();
  const isCustom = Boolean(storedRules && storedRules !== defaultRules);
  return {
    rules: storedRules || defaultRules,
    default_rules: defaultRules,
    version: Number(obj.orchestration_rules_version || 1),
    updated_at: obj.orchestration_rules_updated_at || workflow?.updated_at || null,
    storage_root: storageRoot,
    default_storage_root: defaultRoot,
    is_custom: isCustom,
  };
}

export async function getDefaultOrchestrationRulesPreview(actor, { title = '', task_number = null } = {}) {
  const storageRoot = computeRemoteStorageRoot(task_number, title, actor?.id || 'lead');
  return {
    remote_storage_root: storageRoot,
    orchestration_rules: buildDefaultOrchestrationRules({
      taskNumber: task_number,
      title,
      leadMemberId: actor?.id || 'lead',
      remoteStorageRoot: storageRoot,
    }),
  };
}

export const DEFAULT_DUAL_AUDIT_PROMPT = [
  '请作为严格、独立的对抗审计与验收专家，核查开发方本轮交付：',
  '1. 核对真实源码、实验原件、数值口径与独立复算，主动寻找逻辑漏洞、过拟合/作弊、边界遗漏、精度退化或未验证断言；',
  '2. 如发现任何阻断问题或待修复缺陷，请逐条列出证据与明确修改要求；',
  '3. 仅当全部核心指标与边界验证均无异议、可直接放行时，在回复末尾单独一行输出：[AUDIT_PASS]',
  '4. 若遇到必须由人工拍板或缺少外部权限/资源的硬阻塞，在回复末尾单独一行输出：[AUDIT_BLOCKED]',
].join('\n');

export const DEFAULT_DUAL_FIX_PROMPT = [
  '请根据审计方反馈的每一条问题逐项核实、修复代码或补齐真实实验证据；',
  '完成后请给出清晰的逐条整改对照与最新验证结果。',
].join('\n');

const DUAL_MAX_RELAY_CHARS = 60_000;

export function dualTextHash(text) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  return createHash('sha256').update(clean).digest('hex');
}

export function hasDualMarkerSignal(text, marker) {
  const cleanMarker = String(marker || '').trim();
  if (!cleanMarker || !text) return false;
  const escaped = cleanMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lineRe = new RegExp(`^\\s*(?:[-*>#]+\\s*)*(?:[*_\`]{1,3})?${escaped}(?:[*_\`]{1,3})?\\s*$`, 'im');
  return lineRe.test(String(text));
}

export function detectDualAuditVerdict(text, passMarker = '[AUDIT_PASS]', blockedMarker = '[AUDIT_BLOCKED]') {
  if (hasDualMarkerSignal(text, blockedMarker)) return 'blocked';
  if (hasDualMarkerSignal(text, passMarker)) return 'passed';
  return 'needs_fix';
}

function clipDualRelayText(text, maxChars = DUAL_MAX_RELAY_CHARS) {
  const clean = String(text || '').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}\n\n…（输出过长，已保留前 ${maxChars} 字符，完整记录请查看工作区文件或原会话）`;
}

function makeDualSnippet(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 220);
}

export function buildDualDevKickoffPrompt(workflow, dualLoop) {
  const goalPrompt = String(workflow.objective_json?.goal_prompt || '').trim();
  const cands = Array.isArray(workflow.candidate_resources_json) ? workflow.candidate_resources_json : [];
  const auditWho = dualLoop?.audit_mode === 'colleague' && dualLoop?.audit_member_id
    ? `同事 @${dualLoop.audit_member_id} 的独立对抗审计方`
    : '另一核独立对抗审计方';
  return [
    `【双核自动对抗开发 · 第 1/${dualLoop?.max_rounds || 5} 轮 · 开发方启动】`,
    `任务：TASK-${workflow.task_number} · ${workflow.title}`,
    `工作模式：极简双核交替闭环（你负责开发交付，每轮完成后系统将自动把你的交付成果转交给${auditWho}进行严格独立审计；若发现问题将自动打回给你逐项整改，直至全部通过）。`,
    '',
    '### 任务目标与指令',
    goalPrompt || workflow.title,
    ...(cands.length ? [
      '',
      `### 已授权共享算力池（已自动下发 .am-compute/am-ssh.mjs）`,
      cands.map(c => `- ${c.label} (${c.node})`).join('\n'),
    ] : []),
    '',
    '### 本轮交付要求',
    '1. 自主分析问题、完成代码/配置实现与真实验证；',
    '2. 在回复末尾清晰给出：改动文件/方案说明、实测验证命令与完整输出、关键指标/对照数据及证据路径，以便审计方直接独立复核。',
  ].join('\n');
}

export function buildDualAuditHandoffMessage(workflow, dualLoop, devBranch, devOutput) {
  const devLabel = `${String(devBranch?.harness || 'agy').toUpperCase()}${devBranch?.llm_model ? ` (${devBranch.llm_model})` : ''}`;
  const goalPrompt = String(workflow.objective_json?.goal_prompt || '').trim();
  const passMarker = dualLoop?.pass_marker || '[AUDIT_PASS]';
  const blockedMarker = dualLoop?.blocked_marker || '[AUDIT_BLOCKED]';
  return [
    `【双核自动对抗审计 · 第 ${dualLoop.round}/${dualLoop.max_rounds} 轮 · 来自开发方 ${devLabel} (@${workflow.created_by})】`,
    `任务：TASK-${workflow.task_number} · ${workflow.title}`,
    ...(goalPrompt ? ['', '### 原始任务目标', goalPrompt.slice(0, 4000)] : []),
    '',
    dualLoop.audit_prompt || DEFAULT_DUAL_AUDIT_PROMPT,
    '',
    `（自动闭环判定协议：若全部验收通过请单独一行输出 ${passMarker}；若遇硬阻塞需人工决策请单独一行输出 ${blockedMarker}；否则直接列出须整改的问题清单，系统将自动发回开发方修改。）`,
    '',
    '---',
    '### 开发方本轮交付输出',
    '',
    clipDualRelayText(devOutput),
  ].join('\n');
}

export function buildDualFixHandoffMessage(workflow, dualLoop, nextRound, auditBranch, auditOutput) {
  const auditOwner = auditBranch?.assignee_member_id ? ` · @${auditBranch.assignee_member_id}` : '';
  const auditLabel = `${String(auditBranch?.harness || 'codex').toUpperCase()}${auditBranch?.llm_model ? ` (${auditBranch.llm_model})` : ''}${auditOwner}`;
  return [
    `【双核自动对抗整改 · 第 ${nextRound}/${dualLoop.max_rounds} 轮 · 来自审计方 ${auditLabel}】`,
    `任务：TASK-${workflow.task_number} · ${workflow.title}`,
    '',
    dualLoop.fix_prompt || DEFAULT_DUAL_FIX_PROMPT,
    '',
    '---',
    '### 审计方本轮对抗测试与审计意见',
    '',
    clipDualRelayText(auditOutput),
  ].join('\n');
}

export async function relayDualAuditTurnTx(cx, workflowId, actorId, {
  direction,
  sourceText,
  forceSend = false,
  triggerSource = 'auto',
} = {}) {
  const wf = await one(
    `SELECT w.*, t.number AS task_number FROM tuning_workflows w JOIN tasks t ON t.id = w.task_id WHERE w.id=$1 FOR UPDATE OF w`,
    [workflowId],
    cx,
  );
  if (!wf || wf.objective_json?.workflow_mode !== 'dual_audit') {
    return { skipped: 'not_dual_audit' };
  }
  const obj = wf.objective_json && typeof wf.objective_json === 'object' ? { ...wf.objective_json } : {};
  const loop = obj.dual_loop && typeof obj.dual_loop === 'object' ? { ...obj.dual_loop } : null;
  if (!loop) return { skipped: 'no_dual_loop' };
  if (!forceSend && !loop.enabled) return { skipped: 'loop_disabled' };

  const branches = await many(
    `SELECT * FROM tuning_branches WHERE workflow_id=$1 ORDER BY id FOR UPDATE`,
    [workflowId],
    cx,
  );
  const devBr = branches.find(b => b.branch_key === 'dev');
  const auditBr = branches.find(b => b.branch_key === 'audit');
  if (!devBr || !auditBr) return { skipped: 'missing_dual_branches' };

  const cleanText = String(sourceText || '').trim();
  const hash = dualTextHash(cleanText);
  if (!cleanText || !hash) return { skipped: 'empty_output' };

  const nowIso = new Date().toISOString();
  const prevHistory = Array.isArray(loop.history) ? [...loop.history] : [];
  const effectiveActor = actorId || wf.created_by;

  if (direction === 'dev_to_audit') {
    if (!forceSend && hash === String(loop.last_dev_hash || '')) {
      return { skipped: 'duplicate_dev_hash' };
    }
    if (!forceSend && loop.state !== 'waiting_dev' && loop.state !== 'waiting_accept') {
      return { skipped: `unexpected_state:${loop.state}` };
    }
    // If colleague auditor hasn't accepted invitation yet, park cleanly in waiting_accept and auto-relay upon acceptance!
    if (auditBr.delegation_status === 'pending_acceptance') {
      const nextLoop = {
        ...loop,
        enabled: true,
        state: 'waiting_accept',
        last_dev_hash: hash,
        pending_dev_output: clipDualRelayText(cleanText),
        last_error: null,
        last_summary: `第 ${loop.round}/${loop.max_rounds} 轮开发已完成，等待受邀同事 @${auditBr.delegation_json?.to_member_id || loop.audit_member_id || '同事'} 接收审计邀请后自动转交`,
      };
      obj.dual_loop = nextLoop;
      await cx.query(`UPDATE tuning_workflows SET objective_json=$2, updated_at=now() WHERE id=$1`, [wf.id, JSON.stringify(obj)]);
      await cx.query(`UPDATE tuning_branches SET status='idle', updated_at=now() WHERE id=$1`, [devBr.id]);
      const inviteeId = String(auditBr.delegation_json?.to_member_id || loop.audit_member_id || '').trim();
      if (inviteeId) {
        await notify(cx, wf.task_id, inviteeId, 'tuning_delegation_invite', `tuning:dual_ready:${wf.id}:r${loop.round}`, {
          workflow_id: wf.id,
          task_number: wf.task_number,
          branch_key: 'audit',
          from_member_id: wf.created_by,
          message: `双核对抗审计任务 TASK-${wf.task_number}（${wf.title}）第 ${loop.round} 轮开发已完成交付，等待您接收审计邀请并开启独立对抗审查`,
          url: `/tuning/${wf.id}`,
        });
      }
      await emitTuningEvent(cx, wf, effectiveActor, 'dev', 'dual_audit_waiting_accept', nextLoop.last_summary, { round: loop.round, invitee: inviteeId || null });
      return { ok: true, state: 'waiting_accept', loop: nextLoop };
    }

    const msg = buildDualAuditHandoffMessage(wf, loop, devBr, cleanText);
    const disp = await enqueueDispatch(cx, wf, wf.task_number, auditBr, 'dsh_turn', {
      dual_audit_relay: true,
      dual_round: loop.round,
      dual_direction: 'dev_to_audit',
      dsh_prompt: msg,
      prompt: msg,
      run_label: `双核对抗审计 · 第 ${loop.round}/${loop.max_rounds} 轮`,
      dedupe_suffix: `dual-d2a-r${loop.round}-${hash.slice(0, 10)}${forceSend ? `-${Date.now().toString(36)}` : ''}`,
    });
    let grantForPush = null;
    if (auditBr.codexweb_grant_id) {
      grantForPush = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [auditBr.codexweb_grant_id], cx);
    }
    const nextHistory = [
      ...prevHistory,
      {
        round: loop.round,
        from: 'dev',
        to: 'audit',
        at: nowIso,
        trigger: triggerSource,
        snippet: makeDualSnippet(cleanText),
        full_text: clipDualRelayText(cleanText, 24000),
      },
    ].slice(-40);
    const nextLoop = {
      ...loop,
      enabled: true,
      state: 'waiting_audit',
      last_dev_hash: hash,
      last_relay_at: nowIso,
      last_error: null,
      last_summary: `第 ${loop.round}/${loop.max_rounds} 轮 · 已自动将开发交付转交审计方，等待独立对抗审计结论`,
      history: nextHistory,
    };
    delete nextLoop.pending_dev_output;
    obj.dual_loop = nextLoop;
    await cx.query(`UPDATE tuning_workflows SET status='running', objective_json=$2, updated_at=now() WHERE id=$1`, [wf.id, JSON.stringify(obj)]);
    await cx.query(`UPDATE tuning_branches SET status='idle', updated_at=now() WHERE id=$1`, [devBr.id]);
    await cx.query(`UPDATE tuning_branches SET status='running', last_summary=$2, updated_at=now() WHERE id=$1`, [auditBr.id, `第 ${loop.round} 轮对抗审计已下发，等待审计方回复`]);
    await emitTuningEvent(cx, wf, effectiveActor, 'audit', 'dual_audit_relayed', nextLoop.last_summary, { round: loop.round, direction: 'dev_to_audit', dispatch_id: disp?.id || null });
    return {
      ok: true,
      state: 'waiting_audit',
      loop: nextLoop,
      dispatch: disp,
      ...(disp && grantForPush ? { pushItem: { grant: grantForPush, dispatch: disp } } : {}),
    };
  }

  if (direction === 'audit_to_dev') {
    if (!forceSend && hash === String(loop.last_audit_hash || '')) {
      return { skipped: 'duplicate_audit_hash' };
    }
    if (!forceSend && loop.state !== 'waiting_audit') {
      return { skipped: `unexpected_state:${loop.state}` };
    }
    const verdict = detectDualAuditVerdict(cleanText, loop.pass_marker || '[AUDIT_PASS]', loop.blocked_marker || '[AUDIT_BLOCKED]');

    if (verdict === 'passed' && !forceSend) {
      const nextHistory = [
        ...prevHistory,
        {
          round: loop.round,
          from: 'audit',
          to: 'done',
          verdict: 'passed',
          at: nowIso,
          trigger: triggerSource,
          snippet: makeDualSnippet(cleanText),
          full_text: clipDualRelayText(cleanText, 24000),
        },
      ].slice(-40);
      const nextLoop = {
        ...loop,
        enabled: false,
        state: 'passed',
        last_audit_hash: hash,
        last_relay_at: nowIso,
        last_error: null,
        last_summary: `第 ${loop.round}/${loop.max_rounds} 轮 · 审计通过（${loop.pass_marker || '[AUDIT_PASS]'}），双核自动闭环完成`,
        history: nextHistory,
      };
      obj.dual_loop = nextLoop;
      await cx.query(`UPDATE tuning_workflows SET status='waiting_review', stage='independent_review', objective_json=$2, updated_at=now() WHERE id=$1`, [wf.id, JSON.stringify(obj)]);
      await cx.query(`UPDATE tuning_branches SET status='completed', updated_at=now() WHERE id IN ($1, $2)`, [devBr.id, auditBr.id]);
      await emitTuningEvent(cx, wf, effectiveActor, 'audit', 'dual_audit_passed', nextLoop.last_summary, { round: loop.round, verdict: 'passed' });
      await notify(cx, wf.task_id, wf.created_by, 'tuning_delivery_ready', `tuning:dual_pass:${wf.id}:r${loop.round}`, {
        workflow_id: wf.id,
        task_number: wf.task_number,
        message: `✅ 双核对抗审计 TASK-${wf.task_number}（${wf.title}）在第 ${loop.round} 轮已通过独立审计 (${loop.pass_marker || '[AUDIT_PASS]'})，可前往工作台查看最终报告并一键结项`,
        url: `/tuning/${wf.id}`,
      });
      return { ok: true, state: 'passed', verdict: 'passed', loop: nextLoop };
    }

    if (verdict === 'blocked' && !forceSend) {
      const nextHistory = [
        ...prevHistory,
        {
          round: loop.round,
          from: 'audit',
          to: 'blocked',
          verdict: 'blocked',
          at: nowIso,
          trigger: triggerSource,
          snippet: makeDualSnippet(cleanText),
          full_text: clipDualRelayText(cleanText, 24000),
        },
      ].slice(-40);
      const nextLoop = {
        ...loop,
        enabled: false,
        state: 'blocked',
        last_audit_hash: hash,
        last_relay_at: nowIso,
        last_error: null,
        last_summary: `第 ${loop.round}/${loop.max_rounds} 轮 · 审计标记硬阻塞（${loop.blocked_marker || '[AUDIT_BLOCKED]'}），请人工拍板`,
        history: nextHistory,
      };
      obj.dual_loop = nextLoop;
      await cx.query(`UPDATE tuning_workflows SET objective_json=$2, updated_at=now() WHERE id=$1`, [wf.id, JSON.stringify(obj)]);
      await cx.query(`UPDATE tuning_branches SET status='idle', updated_at=now() WHERE id IN ($1, $2)`, [devBr.id, auditBr.id]);
      await emitTuningEvent(cx, wf, effectiveActor, 'audit', 'dual_audit_blocked', nextLoop.last_summary, { round: loop.round, verdict: 'blocked' });
      await notify(cx, wf.task_id, wf.created_by, 'tuning_human_escalation', `tuning:dual_blk:${wf.id}:r${loop.round}`, {
        workflow_id: wf.id,
        task_number: wf.task_number,
        summary: nextLoop.last_summary,
        message: `🚫 双核对抗审计 TASK-${wf.task_number} 第 ${loop.round} 轮被审计方标记硬阻塞，请人工拍板后恢复继续`,
        url: `/tuning/${wf.id}`,
      });
      return { ok: true, state: 'blocked', verdict: 'blocked', loop: nextLoop };
    }

    if (loop.round >= loop.max_rounds && !forceSend) {
      const nextHistory = [
        ...prevHistory,
        {
          round: loop.round,
          from: 'audit',
          to: 'max_rounds',
          verdict: 'needs_fix',
          at: nowIso,
          trigger: triggerSource,
          snippet: makeDualSnippet(cleanText),
          full_text: clipDualRelayText(cleanText, 24000),
        },
      ].slice(-40);
      const nextLoop = {
        ...loop,
        enabled: false,
        state: 'max_rounds',
        last_audit_hash: hash,
        last_relay_at: nowIso,
        last_error: null,
        last_summary: `已达最大交替轮次（${loop.round}/${loop.max_rounds}），可一键增加轮次后继续`,
        history: nextHistory,
      };
      obj.dual_loop = nextLoop;
      await cx.query(`UPDATE tuning_workflows SET objective_json=$2, updated_at=now() WHERE id=$1`, [wf.id, JSON.stringify(obj)]);
      await cx.query(`UPDATE tuning_branches SET status='idle', updated_at=now() WHERE id IN ($1, $2)`, [devBr.id, auditBr.id]);
      await emitTuningEvent(cx, wf, effectiveActor, 'audit', 'dual_audit_max_rounds', nextLoop.last_summary, { round: loop.round, max_rounds: loop.max_rounds });
      return { ok: true, state: 'max_rounds', verdict: 'needs_fix', loop: nextLoop };
    }

    const nextRound = Number(loop.round || 1) + 1;
    const nextMax = Math.max(Number(loop.max_rounds || 5), nextRound);
    const msg = buildDualFixHandoffMessage(wf, { ...loop, max_rounds: nextMax }, nextRound, auditBr, cleanText);
    const disp = await enqueueDispatch(cx, wf, wf.task_number, devBr, 'dsh_turn', {
      dual_audit_relay: true,
      dual_round: nextRound,
      dual_direction: 'audit_to_dev',
      dsh_prompt: msg,
      prompt: msg,
      run_label: `双核对抗整改 · 第 ${nextRound}/${nextMax} 轮`,
      dedupe_suffix: `dual-a2d-r${nextRound}-${hash.slice(0, 10)}${forceSend ? `-${Date.now().toString(36)}` : ''}`,
    });
    const nextHistory = [
      ...prevHistory,
      {
        round: loop.round,
        from: 'audit',
        to: 'dev',
        verdict: 'needs_fix',
        at: nowIso,
        trigger: triggerSource,
        snippet: makeDualSnippet(cleanText),
        full_text: clipDualRelayText(cleanText, 24000),
      },
    ].slice(-40);
    const nextLoop = {
      ...loop,
      enabled: true,
      round: nextRound,
      max_rounds: nextMax,
      state: 'waiting_dev',
      last_audit_hash: hash,
      last_relay_at: nowIso,
      last_error: null,
      last_summary: `第 ${nextRound}/${nextMax} 轮 · 已将审计问题发回开发方整改`,
      history: nextHistory,
    };
    obj.dual_loop = nextLoop;
    await cx.query(`UPDATE tuning_workflows SET status='running', objective_json=$2, updated_at=now() WHERE id=$1`, [wf.id, JSON.stringify(obj)]);
    await cx.query(`UPDATE tuning_branches SET status='idle', updated_at=now() WHERE id=$1`, [auditBr.id]);
    await cx.query(`UPDATE tuning_branches SET status='running', last_summary=$2, updated_at=now() WHERE id=$1`, [devBr.id, `第 ${nextRound} 轮按审计意见整改中`]);
    await emitTuningEvent(cx, wf, effectiveActor, 'dev', 'dual_audit_relayed', nextLoop.last_summary, { round: nextRound, direction: 'audit_to_dev', dispatch_id: disp?.id || null });
    return { ok: true, state: 'waiting_dev', verdict: 'needs_fix', loop: nextLoop, dispatch: disp };
  }

  return { skipped: 'invalid_direction' };
}

export async function runDualAuditTickForWorkflow(workflowId) {
  await ensureTuningSchema();
  const txRes = await transaction(async cx => {
    const wf = await one(`SELECT * FROM tuning_workflows WHERE id=$1`, [workflowId], cx);
    if (!wf || wf.status !== 'running' || wf.objective_json?.workflow_mode !== 'dual_audit') {
      return null;
    }
    const loop = wf.objective_json?.dual_loop;
    if (!loop || !loop.enabled) return null;
    if (loop.state !== 'waiting_dev' && loop.state !== 'waiting_audit') return null;

    const targetKey = loop.state === 'waiting_dev' ? 'dev' : 'audit';
    const br = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [workflowId, targetKey], cx);
    if (!br || br.status !== 'idle') return null;
    const pendingDisp = await one(
      `SELECT id FROM tuning_dispatches WHERE workflow_id=$1 AND branch_key=$2 AND status IN ('pending','claimed') LIMIT 1`,
      [workflowId, targetKey],
      cx,
    );
    if (pendingDisp) return null;
    const replyText = String(br.runtime_context_json?.last_full_reply || '').trim();
    if (!replyText) return null;
    // Ignore synthetic session-bind / handoff placeholder stubs (never mistake an unexecuted session bind for a real model reply!)
    if (/^\[?(?:DSH|AGY|Codex)\]?\s*(?:交接包已就绪|会话已就绪|已绑定会话)|未执行模型轮次|等待首次打开/i.test(replyText)) {
      return null;
    }
    const direction = targetKey === 'dev' ? 'dev_to_audit' : 'audit_to_dev';
    return relayDualAuditTurnTx(cx, workflowId, wf.created_by, {
      direction,
      sourceText: replyText,
      forceSend: false,
      triggerSource: 'auto_tick',
    });
  });
  if (txRes?.pushItem) {
    const actor = { id: 'system', name: 'system', role: 'admin' };
    await drainA2ADispatchPushes(actor, [txRes.pushItem]).catch(() => {});
  }
  return txRes;
}

export const objectiveSchema = z.object({
  goal_prompt: z.string().trim().max(100000).optional().default(''),
  workflow_mode: z.enum(['free_collab', 'dual_audit']).optional(),
  dual_loop: z.record(z.string(), z.unknown()).optional(),
  ttft_ms: z.number().finite().positive().max(1_000_000).nullable().optional(),
  tpot_ms: z.number().finite().positive().max(1_000_000).nullable().optional(),
  throughput_tps: z.number().finite().positive().max(10_000_000).nullable().optional(),
  accuracy_gate: z.string().trim().max(500).optional().transform(v => (v && v.trim()) ? v.trim() : '按自然语言任务目标与交付证据核验'),
  custom_notes: z.string().trim().max(16000).default(''),
  orchestration_rules: z.string().trim().max(16000).optional(),
  orchestration_rules_version: z.number().int().positive().optional(),
  orchestration_rules_updated_at: z.string().max(80).optional(),
  remote_storage_root: z.string().trim().max(300).optional(),
  auto_kickoff: z.boolean().optional(),
  delivery_kind: z.enum(['auto', 'inference_service', 'file_artifact']).optional(),
  require_image: z.boolean().optional(),
}).strict();

export const metricSchema = z.object({
  ttft_ms: z.number().finite().positive().max(1_000_000).nullable().optional(),
  tpot_ms: z.number().finite().positive().max(1_000_000).nullable().optional(),
  throughput_tps: z.number().finite().positive().max(10_000_000).nullable().optional(),
  accuracy_ok: z.boolean().nullable().optional(),
  accuracy_note: z.string().trim().max(400).default(''),
}).strict();

export const backupDelegateSpecSchema = z.object({
  member_id: z.string().trim().min(1).max(80),
  note: z.string().trim().max(400).optional().default(''),
}).strict();

export const branchSpecSchema = z.object({
  branch_key: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,31}$/),
  title: z.string().trim().min(1).max(120),
  role: z.enum(['master', 'framework', 'operator', 'verifier']),
  track: z.enum(['lead', 'track_fast', 'track_formal', 'standalone_op']),
  harness: z.enum(['dsh', 'codex', 'agy']).default('dsh'),
  llm_provider: z.string().trim().max(80).optional().default(''),
  llm_model: z.string().trim().max(120).optional().default(''),
  reasoning_effort: z.string().trim().max(40).optional().default(''),
  project_path: z.string().trim().min(1).max(260),
  skill_ref: z.string().trim().min(1).max(120).default('agent-led-inference-tuner'),
  skills: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
  agents_preset_mode: z.enum(['overlay', 'project_write']).default('overlay'),
  agents_preset_text: z.string().max(16000).default(''),
  design_ready: z.boolean().default(false),
  dies: z.array(dieSchema).max(128).default([]),
  delegate_to_member_id: z.string().trim().max(80).optional(),
  delegation_mode: z.enum(['assign', 'transfer']).default('assign'),
  delegation_note: z.string().trim().max(600).default(''),
  allow_split: z.boolean().optional(),
  max_splits: z.number().int().min(1).max(8).optional().default(2),
  scope_contract: z.string().trim().max(1000).optional().default(''),
  termination_criteria: z.string().trim().max(600).optional().default(''),
  backup_delegates: z.array(backupDelegateSpecSchema).max(6).optional().default([]),
  target_agent_id: z.string().trim().max(80).nullable().optional(),
}).strict();

export const splitShardSpecSchema = z.object({
  title: z.string().trim().min(2).max(120),
  scope_contract: z.string().trim().min(6).max(1000),
  termination_criteria: z.string().trim().min(4).max(600),
  prompt: z.string().trim().min(6).max(32000),
  preferred_servers: z.array(z.string().trim().min(1).max(120)).max(16).optional().default([]),
  harness: z.enum(['dsh', 'codex', 'agy']).optional(),
  assignee_member_id: z.string().trim().max(80).optional(),
}).strict();

function tokenizeScopeText(text) {
  const s = String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ' ').trim();
  const tokens = new Set();
  for (const part of s.split(/\s+/)) {
    if (!part) continue;
    if (/^[a-z0-9_-]+$/.test(part)) {
      if (part.length >= 2) tokens.add(part);
    } else {
      // CJK bigrams for accurate Chinese scope overlap detection
      const chars = Array.from(part);
      if (chars.length === 1) tokens.add(chars[0]);
      for (let i = 0; i < chars.length - 1; i++) {
        tokens.add(chars[i] + chars[i + 1]);
      }
    }
  }
  return tokens;
}

function computeScopeOverlap(textA, textB) {
  const a = tokenizeScopeText(textA);
  const b = tokenizeScopeText(textB);
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

async function normalizeBackupDelegates(cx, actor, primaryMemberId, rawList, existingList = []) {
  const prevMap = new Map(
    (Array.isArray(existingList) ? existingList : [])
      .filter(x => x && x.member_id)
      .map(x => [String(x.member_id), x]),
  );
  const out = [];
  const newlyAdded = [];
  const seen = new Set();
  for (const raw of (Array.isArray(rawList) ? rawList : [])) {
    const mid = String(raw?.member_id || '').trim();
    if (!mid || seen.has(mid)) continue;
    ensure(mid !== primaryMemberId, 'BACKUP_SAME_AS_PRIMARY', `备选委派人 @${mid} 已是该子任务主负责人，无需重复添加`, 400);
    const mem = await one(`SELECT id, name, role, active FROM members WHERE id=$1`, [mid], cx);
    ensure(mem && mem.active, 'MEMBER_NOT_FOUND', `未找到有效的备选同事账号：${mid}`, 404);
    seen.add(mid);
    const prev = prevMap.get(mid);
    if (prev && (prev.status === 'accepted' || prev.status === 'pending_acceptance')) {
      out.push({
        ...prev,
        member_name: mem.name,
        note: raw.note !== undefined ? String(raw.note || '').trim().slice(0, 400) : (prev.note || ''),
      });
    } else {
      const entry = {
        delegation_id: randomUUID(),
        member_id: mem.id,
        member_name: mem.name,
        from_member_id: actor.id,
        status: 'pending_acceptance',
        note: String(raw.note || '').trim().slice(0, 400),
        requested_at: new Date().toISOString(),
        agent_id: null,
        agent_name: '',
        agent_kind: null,
        harness: null,
        project_path: null,
        codexweb_grant_id: null,
        accepted_at: null,
      };
      out.push(entry);
      newlyAdded.push(entry);
    }
  }
  return { entries: out, newlyAdded };
}

export const overseerInviteSpecSchema = z.object({
  member_id: z.string().trim().min(1).max(80),
  scope: z.string().trim().min(1).max(64).default('workflow'),
  note: z.string().trim().max(600).default(''),
}).strict();

export const candidateResourceSchema = z.object({
  resource_id: z.string().max(80).optional(),
  label: z.string().trim().min(1).max(160),
  node: z.string().trim().min(1).max(120),
  chip: z.string().trim().max(40).optional(),
  cards: z.array(z.string().max(32)).max(128).default([]),
}).strict();

export const dualAuditConfigSchema = z.object({
  max_rounds: z.number().int().min(1).max(200).default(5),
  audit_prompt: z.string().trim().max(16000).optional().default(''),
  fix_prompt: z.string().trim().max(16000).optional().default(''),
  pass_marker: z.string().trim().min(2).max(64).optional().default('[AUDIT_PASS]'),
  blocked_marker: z.string().trim().min(2).max(64).optional().default('[AUDIT_BLOCKED]'),
  dev_harness: z.enum(['dsh', 'codex', 'agy']).default('agy'),
  dev_agent_id: z.string().trim().max(80).optional().default(''),
  dev_llm_provider: z.string().trim().max(80).optional().default(''),
  dev_llm_model: z.string().trim().max(120).optional().default(''),
  dev_reasoning_effort: z.string().trim().max(40).optional().default(''),
  dev_project_path: z.string().trim().max(260).optional().default('projects/AM-双核开发'),
  dev_skills: z.array(z.string().trim().min(1).max(120)).max(20).optional().default([]),
  audit_mode: z.enum(['colleague', 'self']).default('colleague'),
  audit_member_id: z.string().trim().max(80).optional().default(''),
  audit_note: z.string().trim().max(600).optional().default(''),
  audit_harness: z.enum(['dsh', 'codex', 'agy']).default('codex'),
  audit_agent_id: z.string().trim().max(80).optional().default(''),
  audit_llm_provider: z.string().trim().max(80).optional().default(''),
  audit_llm_model: z.string().trim().max(120).optional().default(''),
  audit_reasoning_effort: z.string().trim().max(40).optional().default(''),
  audit_project_path: z.string().trim().max(260).optional().default('projects/AM-独立监管审计'),
  audit_skills: z.array(z.string().trim().min(1).max(120)).max(20).optional().default([]),
}).strict();

export const createWorkflowSchema = z.object({
  project_id: z.uuid(),
  title: z.string().trim().min(2).max(160),
  workflow_mode: z.enum(['free_collab', 'dual_audit']).optional().default('free_collab'),
  dual_config: dualAuditConfigSchema.optional(),
  model_name: z.string().trim().max(120).optional().transform(v => (v && v.trim()) ? v.trim() : '自动探测（由目标描述与实机环境决定）'),
  framework_name: z.string().trim().max(120).optional().transform(v => (v && v.trim()) ? v.trim() : '自动识别（由主控登录目标机探测）'),
  hardware_profile: z.string().trim().min(1).max(600).default('动态共享算力池（按需借用、完成释放）'),
  target_agent_id: z.string().trim().max(80).default('managed-default'),
  candidate_resources: z.array(candidateResourceSchema).max(200).default([]),
  objective: objectiveSchema,
  baseline: metricSchema.optional(),
  no_progress_review_rounds: z.number().int().min(1).max(20).default(3),
  offline_failsafe_multiplier: z.number().int().min(2).max(5).default(2),
  codexweb_origin: z.string().trim().url().max(240).optional(),
  orchestration_rules: z.string().trim().max(16000).optional(),
  remote_storage_root: z.string().trim().max(300).optional(),
  branches: z.array(branchSpecSchema).min(1).max(12).optional(),
  overseer_invites: z.array(overseerInviteSpecSchema).max(4).optional(),
}).strict();

function defaultBranches(modelName) {
  return [
    {
      branch_key: 'lead',
      title: `主控协调 · ${modelName}`,
      role: 'master',
      track: 'lead',
      harness: 'dsh',
      project_path: AM_PROJECT_CATEGORIES.inference.path,
      skill_ref: 'agent-led-inference-tuner',
      skills: ['agent-led-inference-tuner', 'long-context-orchestrator', 'inference-kb', 'inference-reproduction'],
      agents_preset_mode: 'overlay',
      agents_preset_text: '',
      design_ready: true,
      dies: [],
    },
    {
      branch_key: 'fw-main',
      title: '框架渐进调优（按需动态借用共享算力）',
      role: 'framework',
      track: 'track_formal',
      harness: 'dsh',
      project_path: AM_PROJECT_CATEGORIES.inference.path,
      skill_ref: 'agent-led-inference-tuner',
      skills: ['agent-led-inference-tuner', 'inference-request-trace', 'inference-reproduction', 'megakernel-integration'],
      agents_preset_mode: 'overlay',
      agents_preset_text: '',
      design_ready: true,
      dies: [],
    },
    {
      branch_key: 'op-fast-1',
      title: '算子快速原型探索（单卡沙箱）',
      role: 'operator',
      track: 'track_fast',
      harness: 'dsh',
      project_path: AM_PROJECT_CATEGORIES.operator.path,
      skill_ref: '',
      skills: [],
      agents_preset_mode: 'overlay',
      agents_preset_text: '',
      design_ready: false,
      dies: [],
    },
    {
      branch_key: 'op-formal-1',
      title: '独立算子/MegaKernel 正式验收线',
      role: 'operator',
      track: 'track_formal',
      harness: 'dsh',
      project_path: AM_PROJECT_CATEGORIES.operator.path,
      skill_ref: '',
      skills: [],
      agents_preset_mode: 'overlay',
      agents_preset_text: '',
      design_ready: false,
      dies: [],
    },
  ];
}

export function isValidEvidenceRef(ref) {
  const s = String(ref || '').trim();
  return s.length >= 3 && s !== 'baseline-init';
}

export function isMetricWithinBounds(metric) {
  if (!metric || typeof metric !== 'object') return false;
  const check = (v, max) => v == null || (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= max);
  return check(metric.ttft_ms == null ? null : Number(metric.ttft_ms), 1_000_000)
    && check(metric.tpot_ms == null ? null : Number(metric.tpot_ms), 1_000_000)
    && check(metric.throughput_tps == null ? null : Number(metric.throughput_tps), 10_000_000);
}

export function evaluateGoalMet(objective, metric, expectedObjectiveVersion = null) {
  if (!objective || !metric || typeof metric !== 'object' || Object.keys(metric).length === 0) {
    return { met: false, reasons: ['缺少当前目标版本的有效实测指标，禁止自动达标'], satisfied_count: 0, total_constraints: 0 };
  }
  const reasons = [];
  if (metric.is_reference_baseline === true) {
    reasons.push('参考基线未经独立实测验证，仅作对比参考，不可用于达标判定');
  }
  if (metric.evidence_ref !== undefined && !isValidEvidenceRef(metric.evidence_ref)) {
    reasons.push('缺少有效可追溯的实测证据引用 (evidence_ref 须至少 3 字符且非基线占位符)');
  }
  if (metric.stale_for_objective === true) {
    reasons.push('已有成绩均属于旧目标版本且已失效，请在新目标下重新实测或登记人工豁免');
  }
  if (expectedObjectiveVersion != null) {
    const mv = metric.objective_version ?? metric.evaluated_at_version ?? null;
    if (mv == null || Number(mv) !== Number(expectedObjectiveVersion)) {
      reasons.push(`当前成绩版本 (v${mv ?? '未知'}) 与当前目标版本 (v${expectedObjectiveVersion}) 不一致`);
    }
  }
  let checkedNumeric = 0;
  let satisfied = 0;
  if (objective.ttft_ms != null) {
    checkedNumeric++;
    const v = metric.ttft_ms == null ? NaN : Number(metric.ttft_ms);
    if (!Number.isFinite(v) || v <= 0 || v > 1_000_000) {
      reasons.push('缺少有效范围内的 TTFT 实测值');
    } else if (v > Number(objective.ttft_ms)) {
      reasons.push(`TTFT ${v}ms > 目标 ${objective.ttft_ms}ms`);
    } else {
      satisfied++;
    }
  }
  if (objective.tpot_ms != null) {
    checkedNumeric++;
    const v = metric.tpot_ms == null ? NaN : Number(metric.tpot_ms);
    if (!Number.isFinite(v) || v <= 0 || v > 1_000_000) {
      reasons.push('缺少有效范围内的 TPOT 实测值');
    } else if (v > Number(objective.tpot_ms)) {
      reasons.push(`TPOT ${v}ms > 目标 ${objective.tpot_ms}ms`);
    } else {
      satisfied++;
    }
  }
  if (objective.throughput_tps != null) {
    checkedNumeric++;
    const v = metric.throughput_tps == null ? NaN : Number(metric.throughput_tps);
    if (!Number.isFinite(v) || v <= 0 || v > 10_000_000) {
      reasons.push('缺少有效范围内的吞吐实测值');
    } else if (v < Number(objective.throughput_tps)) {
      reasons.push(`吞吐 ${v} tok/s < 目标 ${objective.throughput_tps} tok/s`);
    } else {
      satisfied++;
    }
  }
  const hasGoalPrompt = String(objective.goal_prompt || '').trim().length >= 4;
  if (checkedNumeric === 0 && !hasGoalPrompt) reasons.push('未配置可量化目标指标或自然语言任务目标');
  if (metric.accuracy_ok !== true) {
    reasons.push(checkedNumeric === 0 && hasGoalPrompt ? '自然语言目标交付验证未通过 (accuracy_ok != true)' : '精度门禁未实测通过 (accuracy_ok != true)');
  } else {
    satisfied++;
  }
  return { met: reasons.length === 0, reasons, satisfied_count: satisfied, total_constraints: checkedNumeric + 1 };
}

async function getQuarantinedLeases(cx, workflowId, branchKey = null) {
  if (branchKey) {
    return many(
      `SELECT * FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state='quarantined' ORDER BY server_id, die_id`,
      [workflowId, branchKey],
      cx,
    );
  }
  return many(
    `SELECT * FROM tuning_leases WHERE workflow_id=$1 AND state='quarantined' ORDER BY branch_key, server_id, die_id`,
    [workflowId],
    cx,
  );
}

async function assertBranchNotQuarantined(cx, workflowId, branch, actionLabel = '此操作') {
  const qLeases = await getQuarantinedLeases(cx, workflowId, branch.branch_key);
  if (branch.status === 'quarantined' || qLeases.length > 0) {
    const diesText = qLeases.length ? `（仍有 ${qLeases.length} 张冻结卡位：${qLeases.map(l => `${l.server_id}#Die${l.die_id}`).join(', ')}）` : '';
    ensure(
      false,
      'QUARANTINED_NEEDS_RECONCILE',
      `分支 ${branch.branch_key} 处于故障隔离状态${diesText}，禁止通过「${actionLabel}」绕过隔离，请先执行「核对放卡」并填写现场清理证据`,
      409,
    );
  }
}

function assertWorkflowExecutable(workflow, branch = null, actionLabel = '执行新任务', opts = {}) {
  ensure(
    workflow.status !== 'paused',
    'WORKFLOW_PAUSED',
    `工作流当前已全局暂停，禁止${actionLabel}；请先点击「恢复运行」显式解除暂停`,
    409,
  );
  ensure(
    workflow.status !== 'completed',
    'WORKFLOW_COMPLETED',
    `工作流已验收结项，禁止${actionLabel}`,
    409,
  );
  if (opts.allowWaitingReview !== true) {
    ensure(
      workflow.status !== 'waiting_review',
      'WORKFLOW_WAITING_REVIEW',
      `工作流当前处于待独立审核状态，禁止${actionLabel}；如需继续调优请先撤回送审单`,
      409,
    );
  }
  if (branch) {
    ensure(
      !['paused', 'paused_guardrail', 'cancelled', 'completed'].includes(branch.status),
      'BRANCH_NOT_EXECUTABLE',
      `分支 ${branch.branch_key} 当前状态为 ${branch.status}，禁止${actionLabel}；请先显式恢复`,
      409,
    );
    if (opts.requireAdmitted !== false) {
      const formalUnready = (branch.track === 'track_formal' && !branch.design_ready)
        || branch.status === 'queued'
        || branch.runtime_context_json?.never_started === true;
      ensure(
        !formalUnready,
        'DESIGN_READY_REQUIRED',
        `分支 ${branch.branch_key} 尚未通过 DESIGN_READY 准入门禁（当前状态 ${branch.status}），禁止${actionLabel}`,
        409,
      );
    }
  }
}

function freezeRunningSteps(steps, reason = '分支故障隔离，已冻结执行中步骤') {
  if (!Array.isArray(steps) || !steps.length) return steps || [];
  const nowIso = new Date().toISOString();
  return steps.map(s => (s.status === 'running' ? { ...s, status: 'blocked', evidence: reason.slice(0, 220), updated_at: nowIso } : s));
}

async function supersedeExecutionDispatches(cx, workflowId, branchKey = null) {
  if (branchKey) {
    await cx.query(
      `UPDATE tuning_dispatches SET status='superseded', updated_at=now()
       WHERE workflow_id=$1 AND branch_key=$2 AND status='pending'
         AND action NOT IN ('pause_branch', 'cancel_trial', 'stop_workflow')`,
      [workflowId, branchKey],
    );
  } else {
    await cx.query(
      `UPDATE tuning_dispatches SET status='superseded', updated_at=now()
       WHERE workflow_id=$1 AND status='pending'
         AND action NOT IN ('pause_branch', 'cancel_trial', 'stop_workflow')`,
      [workflowId],
    );
  }
}

const TERMINAL_JOB_STATUSES = new Set(['exited', 'completed', 'verified', 'failed', 'stopped', 'cancelled']);
const ACTIVE_JOB_STATUSES = new Set(['started', 'heartbeat', 'running', 'stopping']);

// K01: Single shared check for exploratory / non-acceptance-eligible experiment configs
function isExploratoryConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  const scope = String(cfg.scope || '').trim().toLowerCase();
  return scope === 'exploratory'
    || cfg.exploratory === true
    || cfg.acceptance_eligible === false
    || cfg.is_reference_baseline === true;
}

// K02: Inspect live or stale (heartbeat-expired) external measurement job on a branch
export function inspectExternalJobState(branch, nowMs = Date.now()) {
  const ej = branch?.runtime_context_json?.external_job;
  if (!ej || typeof ej !== 'object' || !ej.job_id) {
    return { present: false, active: false, stale: false, terminal: false, status: null, job_id: null };
  }
  const st = String(ej.status || '');
  if (TERMINAL_JOB_STATUSES.has(st)) {
    return { present: true, active: false, stale: false, terminal: true, status: st, job_id: ej.job_id, job: ej };
  }
  if (st === 'stale') {
    return { present: true, active: false, stale: true, terminal: false, status: 'stale', job_id: ej.job_id, job: ej };
  }
  if (ACTIVE_JOB_STATUSES.has(st)) {
    const expAt = ej.heartbeat_expires_at
      ? Date.parse(ej.heartbeat_expires_at)
      : (ej.heartbeat_ttl_sec && ej.updated_at ? Date.parse(ej.updated_at) + Number(ej.heartbeat_ttl_sec) * 1000 : NaN);
    if (Number.isFinite(expAt) && nowMs > expAt) {
      return { present: true, active: false, stale: true, terminal: false, status: 'stale', expired: true, job_id: ej.job_id, job: ej };
    }
    return { present: true, active: true, stale: false, terminal: false, status: st, job_id: ej.job_id, job: ej };
  }
  return { present: true, active: false, stale: false, terminal: false, status: st, job_id: ej.job_id, job: ej };
}

// K05: Verify a measured experiment covers all numeric KPIs defined in objective AND passed accuracy gate
function hasCompleteObjectiveMetrics(objective, row) {
  if (!row || row.accuracy_ok !== true || !isMetricWithinBounds(row)) return false;
  let checked = 0;
  if (objective?.ttft_ms != null) {
    checked++;
    const v = Number(row.ttft_ms);
    if (row.ttft_ms == null || !Number.isFinite(v) || v <= 0) return false;
  }
  if (objective?.tpot_ms != null) {
    checked++;
    const v = Number(row.tpot_ms);
    if (row.tpot_ms == null || !Number.isFinite(v) || v <= 0) return false;
  }
  if (objective?.throughput_tps != null) {
    checked++;
    const v = Number(row.throughput_tps);
    if (row.throughput_tps == null || !Number.isFinite(v) || v <= 0) return false;
  }
  if (checked === 0) {
    if (String(objective?.goal_prompt || '').trim().length >= 4) {
      return isValidEvidenceRef(row.evidence_ref);
    }
    return row.ttft_ms != null || row.tpot_ms != null || row.throughput_tps != null;
  }
  return true;
}

// K05 & L08: Verify a measured experiment qualifies as a valid baseline for the current objective
function isQualifiedBaselineRow(row, objective) {
  if (!row || row.config_json?.is_baseline === false) return false;
  return hasCompleteObjectiveMetrics(objective, row);
}

// L08 + Closeout: Single authoritative workflow stage computation shared across milestone, resume, withdraw, review-return & change_objective
function computeAuthoritativeRunningStage(eligibleRows, objective, objectiveVersion) {
  const best = pickBestCandidateFromRows(eligibleRows, objective, objectiveVersion);
  if (best && evaluateGoalMet(objective, best, objectiveVersion).met) {
    return 'delivery_closeout';
  }
  if (eligibleRows.some(r => isQualifiedBaselineRow(r, objective))) {
    return 'parallel_explore';
  }
  return 'single_boot_baseline';
}

// Post-Achievement Closeout Flow Helpers (NOT a KPI threshold — runs AFTER acceptance KPI is met, before final closure!)
function parseStrictBoolean(val, fieldName) {
  if (val === undefined) return undefined;
  if (typeof val === 'boolean') return val;
  ensure(false, 'INVALID_BOOLEAN', `字段 ${fieldName} 必须为布尔类型 (true/false)，禁止传入 ${typeof val}`, 400);
}

export function isValidChecksumRef(raw) {
  const s = String(raw || '').trim();
  if (s.length < 6 || /\s/.test(s)) return false;
  if (/^sha256:/i.test(s)) {
    return /^sha256:[0-9a-f]{64}$/i.test(s);
  }
  if (/^[0-9a-f]{64}$/i.test(s)) return true;
  // Otherwise must be a recognizable checksum manifest/file reference (e.g. artifacts/SHA256SUMS or repro/bundle.sha256)
  if ((s.includes('/') || s.includes('.')) && /(sha256|sums)/i.test(s) && !/[<>|*?"]/.test(s)) {
    return true;
  }
  return false;
}

function computePackageDigest(pkg) {
  const p = pkg && typeof pkg === 'object' ? pkg : {};
  const canon = {
    image_ref: String(p.image_ref || '').trim(),
    source_ref: String(p.source_ref || '').trim(),
    launch_cmd_ref: String(p.launch_cmd_ref || '').trim(),
    package_path: String(p.package_path || '').trim(),
    checksum_sha256: String(p.checksum_sha256 || '').trim(),
  };
  if (!canon.image_ref && !canon.source_ref && !canon.launch_cmd_ref && !canon.package_path && !canon.checksum_sha256) {
    return '';
  }
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex').slice(0, 24);
}

function canonicalStabilityKey({ objectiveVersion, objective, pkg, runs }) {
  const obj = objective && typeof objective === 'object' ? objective : {};
  const p = pkg && typeof pkg === 'object' ? pkg : {};
  return JSON.stringify({
    v: Number(objectiveVersion || 1),
    ttft_ms: obj.ttft_ms == null ? null : Number(obj.ttft_ms),
    tpot_ms: obj.tpot_ms == null ? null : Number(obj.tpot_ms),
    throughput_tps: obj.throughput_tps == null ? null : Number(obj.throughput_tps),
    pkg: [
      String(p.image_ref || '').trim(),
      String(p.source_ref || '').trim(),
      String(p.launch_cmd_ref || '').trim(),
      String(p.package_path || '').trim(),
      String(p.checksum_sha256 || '').trim(),
    ],
    runs: (Array.isArray(runs) ? runs : []).map(r => [
      r.ttft_ms == null ? null : Number(r.ttft_ms),
      r.tpot_ms == null ? null : Number(r.tpot_ms),
      r.throughput_tps == null ? null : Number(r.throughput_tps),
      r.accuracy_ok === true,
      String(r.evidence_ref || '').trim(),
    ]),
  });
}

function computeStabilityFingerprint(args) {
  return createHash('sha256').update(canonicalStabilityKey(args)).digest('hex').slice(0, 24);
}

function sanitizeStabilityRuns(rawRuns, objective, candidateMetrics) {
  const arr = Array.isArray(rawRuns) ? rawRuns : [];
  ensure(arr.length <= 10, 'CLOSEOUT_INVALID', '稳定性复测最多记录 10 轮', 400);
  const runs = [];
  for (let i = 0; i < arr.length; i++) {
    const r = arr[i];
    if (!r || typeof r !== 'object') continue;
    const numOrNull = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
    const ttft = numOrNull(r.ttft_ms);
    const tpot = numOrNull(r.tpot_ms);
    const tps = numOrNull(r.throughput_tps);
    if (ttft !== null) ensure(Number.isFinite(ttft) && ttft > 0 && ttft <= 1_000_000, 'CLOSEOUT_INVALID', `稳定性复测第 ${i + 1} 轮 TTFT 数值无效`, 400);
    if (tpot !== null) ensure(Number.isFinite(tpot) && tpot > 0 && tpot <= 1_000_000, 'CLOSEOUT_INVALID', `稳定性复测第 ${i + 1} 轮 TPOT 数值无效`, 400);
    if (tps !== null) ensure(Number.isFinite(tps) && tps > 0 && tps <= 10_000_000, 'CLOSEOUT_INVALID', `稳定性复测第 ${i + 1} 轮吞吐数值无效`, 400);
    const accOk = r.accuracy_ok === undefined ? false : parseStrictBoolean(r.accuracy_ok, `stability_check.runs[${i}].accuracy_ok`);
    runs.push({
      round: i + 1,
      ttft_ms: ttft,
      tpot_ms: tpot,
      throughput_tps: tps,
      accuracy_ok: accOk === true,
      evidence_ref: String(r.evidence_ref || '').trim().slice(0, 320),
      note: String(r.note || '').trim().slice(0, 240),
    });
  }
  const meanOf = (vals) => (vals.length ? Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(3)) : null);
  const spreadPct = (vals) => {
    if (vals.length < 2) return null;
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    return mean > 0 ? Number((((max - min) / mean) * 100).toFixed(2)) : null;
  };
  const driftPct = (mean, ref) => (mean != null && ref != null && Number(ref) > 0
    ? Number((((mean - Number(ref)) / Number(ref)) * 100).toFixed(2))
    : null);
  const ttfts = runs.map(r => r.ttft_ms).filter(v => v != null);
  const tpots = runs.map(r => r.tpot_ms).filter(v => v != null);
  const tpss = runs.map(r => r.throughput_tps).filter(v => v != null);
  const meanTtft = meanOf(ttfts);
  const meanTpot = meanOf(tpots);
  const meanTps = meanOf(tpss);
  const worstTtft = ttfts.length ? Math.max(...ttfts) : null;
  const worstTpot = tpots.length ? Math.max(...tpots) : null;
  const worstTps = tpss.length ? Math.min(...tpss) : null;
  const spreads = [spreadPct(ttfts), spreadPct(tpots), spreadPct(tpss)].filter(v => v != null);
  const maxSpread = spreads.length ? Math.max(...spreads) : null;
  const ttftDrift = driftPct(meanTtft, candidateMetrics?.ttft_ms);
  const tpotDrift = driftPct(meanTpot, candidateMetrics?.tpot_ms);
  const tpsDrift = driftPct(meanTps, candidateMetrics?.throughput_tps);
  const allAccuracyOk = runs.length > 0 && runs.every(r => r.accuracy_ok === true);
  const runMeetsObj = (r) => {
    if (!r.accuracy_ok) return false;
    if (objective?.ttft_ms != null && (r.ttft_ms == null || r.ttft_ms > Number(objective.ttft_ms))) return false;
    if (objective?.tpot_ms != null && (r.tpot_ms == null || r.tpot_ms > Number(objective.tpot_ms))) return false;
    if (objective?.throughput_tps != null && (r.throughput_tps == null || r.throughput_tps < Number(objective.throughput_tps))) return false;
    return true;
  };
  const allMeetObj = runs.length > 0 && runs.every(runMeetsObj);
  const unfavorableDrifts = [
    ttftDrift != null && ttftDrift > 0 ? ttftDrift : 0,
    tpotDrift != null && tpotDrift > 0 ? tpotDrift : 0,
    tpsDrift != null && tpsDrift < 0 ? Math.abs(tpsDrift) : 0,
  ];
  const maxUnfavorableDrift = Number(Math.max(0, ...unfavorableDrifts).toFixed(2));
  let verdict = 'pending';
  if (runs.length > 0) {
    if (!allAccuracyOk || !allMeetObj) verdict = 'regressed';
    else if ((maxSpread != null && maxSpread > 8) || maxUnfavorableDrift > 8) verdict = 'fluctuating';
    else verdict = 'stable';
  }
  return {
    runs,
    computed: {
      rounds_count: runs.length,
      all_accuracy_ok: allAccuracyOk,
      all_meet_objective: allMeetObj,
      mean_ttft_ms: meanTtft,
      mean_tpot_ms: meanTpot,
      mean_throughput_tps: meanTps,
      worst_ttft_ms: worstTtft,
      worst_tpot_ms: worstTpot,
      worst_throughput_tps: worstTps,
      ttft_drift_pct: ttftDrift,
      tpot_drift_pct: tpotDrift,
      tps_drift_pct: tpsDrift,
      max_spread_pct: maxSpread,
      max_unfavorable_drift_pct: maxUnfavorableDrift,
      stable_verdict: verdict,
    },
  };
}

// AR13 & AR10: Distinguish inference-service delivery (needs Docker image_ref) from generic/file-artifact delivery
export function resolveDeliveryKind(workflow, objective) {
  const obj = (objective && typeof objective === 'object') ? objective : (workflow?.objective_json || {});
  if (obj.require_image === true) return 'inference_service';
  if (obj.delivery_kind === 'inference_service' || obj.delivery_kind === 'file_artifact') {
    const goalTxt = `${obj.goal_prompt || ''}\n${obj.custom_notes || ''}`;
    if (obj.delivery_kind === 'file_artifact' && /(?:docker\s*镜像|必须提供镜像|交付镜像|image_ref)/i.test(goalTxt)) {
      return 'inference_service';
    }
    return obj.delivery_kind;
  }
  const hasNumericKpi = obj.ttft_ms != null || obj.tpot_ms != null || obj.throughput_tps != null;
  const hasComputePool = Array.isArray(workflow?.candidate_resources_json) && workflow.candidate_resources_json.length > 0;
  const combined = [
    obj.goal_prompt || '',
    obj.custom_notes || '',
    workflow?.hardware_profile || '',
    workflow?.model_name || '',
    workflow?.framework_name || '',
  ].join('\n');
  const explicitOffline = /(?:禁止联网|禁止登录|不得联网|不得登录|不登录机器|离线工作区|本地目录|只读当前目录)/i.test(combined);
  if (explicitOffline && !hasNumericKpi && !hasComputePool && !/(?:docker\s*镜像|推理镜像|镜像包)/i.test(combined)) {
    return 'file_artifact';
  }
  if (hasNumericKpi || hasComputePool || /(?:910[bc]|npu|gpu|vllm|sglang|deepinfer|triton|ascend|推理框架|推理服务|docker\s*镜像|镜像包|吞吐|ttft|tpot)/i.test(combined)) {
    return 'inference_service';
  }
  return 'file_artifact';
}

// AR08: Detect contradiction between self-reported accuracy_ok=true and raw failure log/config/summary
export function detectEvidenceContradiction({ summary = '', accuracyNote = '', config = {}, evidenceRef = '' } = {}) {
  const cfg = (config && typeof config === 'object') ? config : {};
  for (const k of ['exit_code', 'returncode', 'rc']) {
    if (cfg[k] !== undefined && cfg[k] !== null && Number.isFinite(Number(cfg[k])) && Number(cfg[k]) !== 0) {
      return `config.${k}=${cfg[k]} 非 0（原始执行失败），与 accuracy_ok=true 矛盾`;
    }
  }
  if (cfg.passed === false || cfg.ok === false || cfg.verified === false) {
    return 'config 标注 passed/ok/verified=false，与 accuracy_ok=true 矛盾';
  }
  if (typeof cfg.status === 'string' && /^(?:fail|failed|error|crashed|broken)$/i.test(cfg.status.trim())) {
    return `config.status=${cfg.status}，与 accuracy_ok=true 矛盾`;
  }
  const text = `${String(summary || '')}\n${String(accuracyNote || '')}`;
  const hasFixNegation = /(?:已修复|修复通过|回归通过|不再报错|已解决.*(?:报错|失败)|fixed|all\s+tests?\s+passed|regression\s+passed)/i.test(text);
  const explicitFailureRe = /(?:报错退出|失败退出|字段未修复|尚未修复|未修复|测试失败|回归失败|校验失败|断言失败|未通过验证|exit\s*(?:code)?\s*[=:]?\s*[1-9]\d*|returncode\s*[=:]?\s*[1-9]\d*|Traceback\s*\(most recent call last\)|KeyError\s*:)/i;
  if (explicitFailureRe.test(text) && !hasFixNegation) {
    return '上报摘要/备注明确记录执行报错或尚未修复，与 accuracy_ok=true 矛盾';
  }
  const ref = String(evidenceRef || '').trim();
  if (ref && !ref.includes('..') && (ref.startsWith('/') || ref.endsWith('.json')) && ref.length < 400) {
    try {
      if (fs.existsSync(ref)) {
        const st = fs.statSync(ref);
        if (st.isFile() && st.size > 0 && st.size <= 262144) {
          const raw = fs.readFileSync(ref, 'utf8');
          if (ref.endsWith('.json') || raw.trim().startsWith('{')) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
              for (const k of ['exit_code', 'returncode', 'rc']) {
                if (parsed[k] !== undefined && parsed[k] !== null && Number.isFinite(Number(parsed[k])) && Number(parsed[k]) !== 0) {
                  return `证据文件 ${ref} 记录 ${k}=${parsed[k]}（非零退出码），与 accuracy_ok=true 矛盾`;
                }
              }
              if (parsed.ok === false || parsed.passed === false || parsed.verified === false) {
                return `证据文件 ${ref} 记录 ok/passed/verified=false，与 accuracy_ok=true 矛盾`;
              }
              if (typeof parsed.status === 'string' && /^(?:fail|failed|error|crashed|broken)$/i.test(parsed.status.trim())) {
                return `证据文件 ${ref} 记录 status=${parsed.status}，与 accuracy_ok=true 矛盾`;
              }
            }
          }
        }
      }
    } catch { /* ignore unreadable/non-json external path */ }
  }
  return null;
}

// AR06: Reject duplicate/boilerplate/passive self-healing claims when escalating engineering blockers to human
function validateEngineeringSelfHealingAttempts(attempts) {
  const list = Array.isArray(attempts) ? attempts : [];
  const passiveOnlyRe = /^(?:查看日志|看日志|检查日志|稍后处理|等待别人|等人工|再看看|重试|重试一次|重新运行|暂未处理|无法解决|处理失败|报错了|需要人工|check\s*logs?|wait|retry|later|todo|tbd|none|n\/a)[\s。，.!?！？]*$/i;
  const concreteActionOrEvidenceRe = /(?:错误|报错|返回|退出|exit|rc=|code|http|50[0-9]|40[0-9]|diff|对照|修改|补丁|patch|参数|配置|镜像|容器|权限|脚本|日志|文件|路径|测试|命令|--[a-z0-9-]+|\.[a-z0-9]{2,5}|\/[a-z0-9._-]+|:[0-9]+)/i;
  const seenNorm = new Set();
  const valid = [];
  for (const raw of list) {
    const clean = String(raw || '').trim();
    if (clean.length < 12) continue;
    if (passiveOnlyRe.test(clean)) continue;
    if (!concreteActionOrEvidenceRe.test(clean)) continue;
    const norm = clean.toLowerCase().replace(/[\s，。、；：,.!！?？"'`()（）\[\]【】_-]+/g, '');
    if (norm.length < 8 || seenNorm.has(norm)) continue;
    seenNorm.add(norm);
    valid.push(clean);
  }
  return valid;
}

// AR03: Authoritative distinct verified progress count (eligible non-duplicate experiments + distinct non-duplicate engineering milestones)
export async function computeWorkflowProgressCountTx(cx, workflowId, objectiveVersion) {
  const expRow = await one(
    `SELECT COUNT(DISTINCT md5(
       COALESCE(branch_key, '') || '|' ||
       COALESCE(evidence_ref, '') || '|' ||
       COALESCE(ttft_ms::text, '') || '|' ||
       COALESCE(tpot_ms::text, '') || '|' ||
       COALESCE(throughput_tps::text, '') || '|' ||
       COALESCE(accuracy_ok::text, '') || '|' ||
       COALESCE(accuracy_note, '')
     ))::int AS cnt
     FROM tuning_experiments
     WHERE workflow_id=$1 AND objective_version=$2 AND stale_for_objective=false`,
    [workflowId, Number(objectiveVersion || 1)],
    cx,
  );
  const msRow = await one(
    `SELECT COUNT(DISTINCT COALESCE(
       NULLIF(detail_json->>'progress_fingerprint', ''),
       md5(COALESCE(branch_key, '') || '|' || COALESCE(detail_json->>'evidence_ref', '') || '|' || COALESCE(LEFT(detail_json->>'summary', 200), ''))
     ))::int AS cnt
     FROM tuning_events
     WHERE workflow_id=$1
       AND kind='milestone'
       AND COALESCE((detail_json->>'objective_version')::int, $2) = $2
       AND COALESCE((detail_json->>'has_real_progress')::boolean, false) = true
       AND COALESCE((detail_json->>'ineligible_source')::boolean, false) = false`,
    [workflowId, Number(objectiveVersion || 1)],
    cx,
  );
  const eligibleExps = Number(expRow?.cnt || 0);
  const engineeringMilestones = Number(msRow?.cnt || 0);
  return {
    eligible_experiments: eligibleExps,
    engineering_milestones: engineeringMilestones,
    total_progress: eligibleExps + engineeringMilestones,
  };
}

// AR04: Unified branch termination/cancellation guard (protects sole executable primary trunk across terminate_branch & cancel_trial)
async function assertCanTerminateOrCancelBranchTx(cx, workflow, b, { outcome = 'unspecified', reason = '', actor = null, forceManual = false } = {}) {
  const allOtherWorkers = await many(
    `SELECT b2.*
     FROM tuning_branches b2
     WHERE b2.workflow_id=$1 AND b2.id<>$2 AND b2.role <> 'master' AND b2.track <> 'lead'
       AND b2.status IN ('running', 'idle', 'waiting_answer')`,
    [workflow.id, b.id],
    cx,
  );
  const openWaitsTargetingB = await many(
    `SELECT from_branch FROM tuning_waits WHERE workflow_id=$1 AND to_branch=$2 AND status='open'`,
    [workflow.id, b.branch_key],
    cx,
  );
  const waitingOnB = new Set(openWaitsTargetingB.map(w => String(w.from_branch)));
  const realExecutableSuccessors = allOtherWorkers.filter(w => {
    if (w.track === 'track_formal' && !w.design_ready) return false;
    if (w.runtime_context_json?.never_started === true) return false;
    if (w.status === 'waiting_answer' && waitingOnB.has(String(w.branch_key))) return false;
    return true;
  });
  const isSoleExecutableTrunk = !b.parent_branch_key && realExecutableSuccessors.length === 0;
  if (!isSoleExecutableTrunk || forceManual) return { isSoleExecutableTrunk, realExecutableSuccessors };

  if (outcome === 'converged') {
    const goalEval = evaluateGoalMet(workflow.objective_json, workflow.current_best_json, workflow.objective_version);
    const hasBranchVerifiedExp = Boolean(await one(
      `SELECT id FROM tuning_experiments
       WHERE workflow_id=$1 AND branch_key=$2 AND objective_version=$3
         AND stale_for_objective=false AND accuracy_ok=true
       LIMIT 1`,
      [workflow.id, b.branch_key, Number(workflow.objective_version || 1)],
      cx,
    ));
    const hasBranchVerifiedMs = Boolean(await one(
      `SELECT id FROM tuning_events
       WHERE workflow_id=$1 AND branch_key=$2 AND kind='milestone'
         AND COALESCE((detail_json->>'objective_version')::int, $3) = $3
         AND COALESCE((detail_json->>'has_real_progress')::boolean, false) = true
         AND COALESCE(detail_json->>'evidence_ref', '') <> ''
       LIMIT 1`,
      [workflow.id, b.branch_key, Number(workflow.objective_version || 1)],
      cx,
    ));
    const reasonIndicatesFailure = /(?:报错|失败|未修复|无法修复|没修|卡死|阻塞|error|failed|broken|aborted)/i.test(String(reason || ''));
    ensure(
      (goalEval.met || hasBranchVerifiedExp || hasBranchVerifiedMs) && !reasonIndicatesFailure,
      'CONVERGENCE_EVIDENCE_REQUIRED',
      `「${b.branch_key}」是当前工作流唯一可执行主干，且尚未登记可验证通过成果（或终止理由表明仍存在未修复错误），禁止直接标记为 converged 完成！请先继续修复并提交可验证证据，或先建立可接手的替代分支后再终止。`,
      409,
      { branch_key: b.branch_key, is_last_primary_trunk: true },
    );
    return { isSoleExecutableTrunk, realExecutableSuccessors };
  }

  ensure(
    false,
    'LAST_PRIMARY_BRANCH_PROTECTED',
    `「${b.branch_key}」是当前工作流唯一剩余的可执行主干分支（其余分支均未准入、已停止或正依赖本分支答复），禁止无接手人地终止或取消！请先建立具备执行资格的替代分支，或由负责人通过工作台人工强停/显式确认。`,
    409,
    { branch_key: b.branch_key, is_last_primary_trunk: true, outcome },
  );
  return { isSoleExecutableTrunk, realExecutableSuccessors };
}

// AR09: Whenever dispatches are superseded, ensure no session-less 'running' branch stays stuck displaying fake execution!
export async function reconcileSupersededRunningBranchesTx(cx, supersededRows = []) {
  if (!Array.isArray(supersededRows) || !supersededRows.length) return [];
  const seen = new Set();
  const reconciled = [];
  for (const row of supersededRows) {
    const key = `${row.workflow_id}:${row.branch_key}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const br = await one(
      `SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2 FOR UPDATE`,
      [row.workflow_id, row.branch_key],
      cx,
    );
    if (!br || br.status !== 'running') continue;
    const hasRealSession = Boolean(br.session_id && !String(br.session_id).startsWith('agy_pending_'));
    if (hasRealSession) continue;
    const activeDisp = await one(
      `SELECT id FROM tuning_dispatches WHERE workflow_id=$1 AND branch_key=$2 AND status IN ('pending','claimed') LIMIT 1`,
      [row.workflow_id, row.branch_key],
      cx,
    );
    if (activeDisp) continue;
    const isUnreadyShard = Boolean(br.parent_branch_key) && (
      (br.track === 'track_formal' && !br.design_ready)
      || br.runtime_context_json?.never_started === true
    );
    const nextStatus = isUnreadyShard ? 'cancelled' : 'idle';
    const reasonText = isUnreadyShard
      ? `分片 ${br.branch_key} 首轮派单因父任务/分支未准入已作废（无真实会话），已自动撤销运行态并归还分片名额`
      : `分支 ${br.branch_key} 派单已作废且尚未创建真实会话，已自动从执行中回退为待命态`;
    const nextRt = {
      ...(br.runtime_context_json || {}),
      dispatch_state: 'superseded_cleaned',
      ...(isUnreadyShard ? { cancel_reason: 'dispatch_superseded_no_session', cancelled_at: new Date().toISOString() } : {}),
    };
    await cx.query(
      `UPDATE tuning_branches SET status=$2, last_summary=$3, runtime_context_json=$4, updated_at=now() WHERE id=$1`,
      [br.id, nextStatus, reasonText, JSON.stringify(nextRt)],
    );
    const wf = await one(`SELECT id, task_id, created_by FROM tuning_workflows WHERE id=$1`, [row.workflow_id], cx);
    if (wf) {
      await cx.query(
        `INSERT INTO tuning_events(workflow_id, branch_key, kind, actor_id, title, detail_json)
         VALUES($1, $2, 'dispatch_superseded_reconciled', $3, $4, $5)`,
        [row.workflow_id, row.branch_key, wf.created_by || null, reasonText, JSON.stringify({ branch_key: br.branch_key, next_status: nextStatus, superseded_dispatch_id: row.id || null })],
      );
    }
    reconciled.push({ workflow_id: row.workflow_id, branch_key: br.branch_key, next_status: nextStatus });
  }
  return reconciled;
}

function validateCloseoutCompleteness(closeout, objective, workflow = null) {
  const pkgMissing = [];
  const reproMissing = [];
  const stabMissing = [];
  const pkg = closeout?.repro_package || {};
  const rep = closeout?.independent_repro || {};
  const stab = closeout?.stability_check || {};
  const runs = Array.isArray(stab.runs) ? stab.runs : [];
  const pkgDigest = String(pkg.package_digest || computePackageDigest(pkg));
  const deliveryKind = resolveDeliveryKind(workflow, objective);

  if (deliveryKind === 'inference_service' && String(pkg.image_ref || '').trim().length < 3) {
    pkgMissing.push('缺少调优后框架镜像或离线镜像包路径 (image_ref)');
  }
  if (String(pkg.source_ref || '').trim().length < 3) {
    pkgMissing.push(deliveryKind === 'file_artifact' ? '缺少修复后的脚本/产物文件或源码版本引用 (source_ref)' : '缺少调优后源码版本/commit/补丁引用 (source_ref)');
  }
  if (String(pkg.launch_cmd_ref || '').trim().length < 3) {
    pkgMissing.push(deliveryKind === 'file_artifact' ? '缺少可重放的本地验证命令或脚本入口 (launch_cmd_ref)' : '缺少复现启动配置与压测脚本入口 (launch_cmd_ref)');
  }
  if (!isValidChecksumRef(pkg.checksum_sha256)) {
    pkgMissing.push('校验和格式无效（带 sha256: 前缀或裸摘要须为 64 位十六进制，或填写规范的 SHA256SUMS 文件路径）');
  }
  if (pkg.integrity_checked !== true) pkgMissing.push('尚未确认复现包完整性核查通过 (integrity_checked)');

  if (rep.verified !== true) reproMissing.push('尚未确认复现包可独立拉起并复现成绩 (independent_repro.verified)');
  if (String(rep.clean_env_note || '').trim().length < 3) reproMissing.push('缺少独立复现环境说明 (clean_env_note)');
  if (rep.accuracy_reproduced !== true) reproMissing.push('尚未确认独立复现精度无退化 (accuracy_reproduced)');
  if (!isValidEvidenceRef(rep.evidence_ref)) reproMissing.push('缺少独立复现证据引用 (independent_repro.evidence_ref)');
  if (pkgDigest && rep.bound_package_digest && String(rep.bound_package_digest) !== pkgDigest) {
    reproMissing.push('交付包已变更，独立复现验证未绑定当前最新包摘要');
  }

  if (runs.length < 1) {
    stabMissing.push('至少需完成 1 轮（建议 1–2 轮）独立复现收益稳定性实测');
  } else {
    runs.forEach((r, idx) => {
      if (objective?.ttft_ms != null && (r.ttft_ms == null || !Number.isFinite(Number(r.ttft_ms)) || Number(r.ttft_ms) <= 0)) {
        stabMissing.push(`稳定性复测第 ${idx + 1} 轮缺少有效 TTFT`);
      }
      if (objective?.tpot_ms != null && (r.tpot_ms == null || !Number.isFinite(Number(r.tpot_ms)) || Number(r.tpot_ms) <= 0)) {
        stabMissing.push(`稳定性复测第 ${idx + 1} 轮缺少有效 TPOT`);
      }
      if (objective?.throughput_tps != null && (r.throughput_tps == null || !Number.isFinite(Number(r.throughput_tps)) || Number(r.throughput_tps) <= 0)) {
        stabMissing.push(`稳定性复测第 ${idx + 1} 轮缺少有效吞吐`);
      }
      if (r.accuracy_ok !== true) {
        stabMissing.push(`稳定性复测第 ${idx + 1} 轮精度未通过`);
      }
      if (!isValidEvidenceRef(r.evidence_ref)) {
        stabMissing.push(`稳定性复测第 ${idx + 1} 轮缺少可追踪日志引用 (evidence_ref)`);
      }
    });
  }
  if (String(stab.conclusion || '').trim().length < 4) stabMissing.push('缺少收益稳定性收尾结论说明 (stability_check.conclusion)');
  if (pkgDigest && stab.bound_package_digest && String(stab.bound_package_digest) !== pkgDigest) {
    stabMissing.push('交付包已变更，稳态复测记录未绑定当前最新包摘要');
  }

  const missing = [...pkgMissing, ...reproMissing, ...stabMissing];
  return {
    ok: missing.length === 0,
    missing,
    pkg_ok: pkgMissing.length === 0,
    repro_ok: reproMissing.length === 0,
    stab_ok: stabMissing.length === 0,
    pkg_missing: pkgMissing,
    repro_missing: reproMissing,
    stab_missing: stabMissing,
  };
}

/**
 * A02: Single authoritative waiver validity check — validates objective_version, candidate_experiment_id,
 * and eligibility_fingerprint so a metric waiver for Candidate A NEVER carries over to Candidate B
 * and NEVER implicitly skips closeout when waive_closeout !== true!
 */
function isWaiverValidForCandidate(workflow, liveCandidate, { waiverOverride = undefined, currentFingerprint = null } = {}) {
  const curVer = Number(workflow?.objective_version || 1);
  const w = waiverOverride !== undefined ? waiverOverride : workflow?.waiver_json;
  if (!w || typeof w !== 'object') return false;
  if (Number(w.objective_version) !== curVer) return false;
  if (w.invalidated_for_candidate === true) return false;
  const liveCandId = liveCandidate?.experiment_id ? String(liveCandidate.experiment_id) : null;
  // If waiver was bound to a specific candidate_experiment_id, changing candidates invalidates it!
  if (w.candidate_experiment_id !== undefined) {
    const boundId = w.candidate_experiment_id ? String(w.candidate_experiment_id) : null;
    if (boundId !== liveCandId) return false;
  }
  if (currentFingerprint && w.eligibility_fingerprint && String(w.eligibility_fingerprint) !== String(currentFingerprint)) {
    return false;
  }
  return true;
}

function evaluateCloseoutState(workflow, goalEval, liveCandidate, { useFrozenSnapshot = false, currentFingerprint = null } = {}) {
  const isFrozenView = useFrozenSnapshot && ['waiting_review', 'completed'].includes(workflow?.status);
  const snap = isFrozenView ? (workflow?.delivery_review_json?.snapshot || null) : null;
  // M04: In frozen review/completed view, NEVER fall back to stale workflow.closeout_json when snapshot.closeout is null!
  const co = isFrozenView
    ? ((snap && snap.closeout && typeof snap.closeout === 'object') ? snap.closeout : {})
    : (workflow?.closeout_json && typeof workflow.closeout_json === 'object' ? workflow.closeout_json : {});
  const curVer = Number(workflow?.objective_version || 1);
  const cand = snap?.candidate || liveCandidate || {};
  const candId = cand?.experiment_id ? String(cand.experiment_id) : null;
  const effWaiver = snap ? snap.waiver : workflow?.waiver_json;
  const hasValidWaiver = isWaiverValidForCandidate(workflow, cand, {
    waiverOverride: effWaiver,
    currentFingerprint: isFrozenView ? null : currentFingerprint,
  });
  // A02 & M03: Explicit closeout waiver ONLY when waive_closeout === true!
  // A metric-only waiver (waive_closeout=false) on an existing candidate NEVER skips closeout!
  // Only a zero-experiment close (no candidate to package) without explicit waive_closeout=false skips closeout.
  const explicitCloseoutWaiver = Boolean(
    (isFrozenView && snap?.closeout_waived === true && effWaiver?.waive_closeout === true)
    || (hasValidWaiver && effWaiver.waive_closeout === true),
  );
  const zeroExpNoCandidateWaiver = Boolean(!candId && hasValidWaiver);
  const waiverSkipsCloseout = explicitCloseoutWaiver || zeroExpNoCandidateWaiver;

  const stab = co.stability_check || {};
  const versionMatches = co.objective_version != null && Number(co.objective_version) === curVer;
  // M10: Single source of truth for step progress — reuse validateCloseoutCompleteness!
  const validation = validateCloseoutCompleteness(co, workflow?.objective_json, workflow);
  const pkgDone = validation.pkg_ok;
  const reproDone = validation.repro_ok;
  const stabDone = validation.stab_ok;
  const completedSteps = (pkgDone ? 1 : 0) + (reproDone ? 1 : 0) + (stabDone ? 1 : 0);

  let status = 'not_started';
  let staleReason = null;
  if (workflow?.status === 'completed' && !co.status && !waiverSkipsCloseout) {
    status = 'legacy_completed';
  } else if (co.status === 'invalidated') {
    status = 'invalidated';
    staleReason = co.invalidated_reason || '目标或最优候选已变更，需针对最新候选重新收尾';
  } else if (co.status === 'completed') {
    if (!versionMatches) {
      status = 'invalidated';
      staleReason = `收尾记录属于旧目标 v${co.objective_version}，当前为 v${curVer}`;
    } else if (candId && String(co.candidate_experiment_id || '') !== candId) {
      status = 'invalidated';
      staleReason = `最优候选已更新为「${cand?.run_label || candId}」，原收尾复现包基于「${co.candidate_run_label || co.candidate_experiment_id}」`;
    } else if (!validation.ok) {
      status = 'in_progress';
      staleReason = validation.missing[0] || '收尾检查项未完整通过';
    } else {
      status = 'completed';
    }
  } else if (co.status === 'in_progress') {
    if (!versionMatches || (candId && co.candidate_experiment_id && String(co.candidate_experiment_id) !== candId)) {
      status = 'invalidated';
      staleReason = !versionMatches ? `收尾草稿属于旧目标 v${co.objective_version}` : '最优候选已更新，原收尾草稿已过期';
    } else {
      status = 'in_progress';
    }
  }

  const requiredForDelivery = Boolean(candId || goalEval?.met) && !waiverSkipsCloseout && status !== 'legacy_completed';
  const readyForDelivery = status === 'completed' || status === 'legacy_completed' || waiverSkipsCloseout;
  const review = co.oversight_review;
  const oversightHold = !isFrozenView && status === 'completed'
    && Number(review?.objective_version) === curVer && Number(review?.closeout_revision) === Number(co.revision)
    && Object.values(review?.reviews || {}).some(rec => !resolvedCloseoutReview(rec));

  return {
    status,
    revision: Number(co.revision || 0),
    package_digest: status === 'invalidated' ? '' : String(co.repro_package?.package_digest || computePackageDigest(co.repro_package)),
    stability_fingerprint: status === 'invalidated' ? '' : String(stab.stability_fingerprint || ''),
    required_for_delivery: requiredForDelivery,
    package_ready: readyForDelivery,
    oversight_hold: Boolean(oversightHold),
    ready_for_delivery: readyForDelivery && !oversightHold,
    waived: status !== 'completed' && waiverSkipsCloseout,
    stale_reason: staleReason,
    completed_steps: status === 'invalidated' ? 0 : completedSteps,
    total_steps: 3,
    checklist: {
      repro_package_done: status !== 'invalidated' && pkgDone,
      independent_repro_done: status !== 'invalidated' && reproDone,
      stability_check_done: status !== 'invalidated' && stabDone,
    },
    missing: status === 'completed' ? [] : validation.missing,
    objective_version: co.objective_version ?? null,
    candidate_experiment_id: co.candidate_experiment_id ?? null,
    candidate_run_label: co.candidate_run_label ?? null,
    owner_branch_key: co.owner_branch_key ?? null,
    stable_verdict: status === 'invalidated' ? 'pending' : (stab.computed?.stable_verdict || 'pending'),
    rounds_count: status === 'invalidated' ? 0 : Number(stab.computed?.rounds_count || 0),
    computed: status === 'invalidated' ? null : (stab.computed || null),
    last_dispatch_receipt: status === 'invalidated' ? null : (co.last_dispatch_receipt || null),
  };
}

function mergeCloseoutPayload(prevCo, rawInput, workflow, best, actor, { nextStatus = 'in_progress', isComplete = false } = {}) {
  const nowIso = new Date().toISOString();
  const prevObj = prevCo && typeof prevCo === 'object' ? prevCo : {};
  const sameBinding = Boolean(
    prevObj.status
    && Number(prevObj.objective_version) === Number(workflow.objective_version)
    && (!best?.experiment_id || String(prevObj.candidate_experiment_id || '') === String(best.experiment_id))
    && prevObj.status !== 'invalidated',
  );
  const base = sameBinding ? prevObj : {};
  const inPkg = rawInput.repro_package && typeof rawInput.repro_package === 'object' ? rawInput.repro_package : {};
  const inRep = rawInput.independent_repro && typeof rawInput.independent_repro === 'object' ? rawInput.independent_repro : {};
  const inStab = rawInput.stability_check && typeof rawInput.stability_check === 'object' ? rawInput.stability_check : {};
  const prevPkg = base.repro_package && typeof base.repro_package === 'object' ? base.repro_package : {};
  const prevRep = base.independent_repro && typeof base.independent_repro === 'object' ? base.independent_repro : {};
  const prevStab = base.stability_check && typeof base.stability_check === 'object' ? base.stability_check : {};
  const prevHistory = Array.isArray(base.package_history) ? base.package_history : [];

  // M07: Strict boolean parsing — NEVER coerce "false" string to true!
  const inIntegrity = parseStrictBoolean(inPkg.integrity_checked, 'repro_package.integrity_checked');
  const inReproVerified = parseStrictBoolean(inRep.verified, 'independent_repro.verified');
  const inAccRepro = parseStrictBoolean(inRep.accuracy_reproduced, 'independent_repro.accuracy_reproduced');
  const inAcceptDev = parseStrictBoolean(inStab.accept_deviation, 'stability_check.accept_deviation');

  const candMetrics = {
    ttft_ms: best?.ttft_ms ?? null,
    tpot_ms: best?.tpot_ms ?? null,
    throughput_tps: best?.throughput_tps ?? null,
    accuracy_ok: best?.accuracy_ok ?? null,
    evidence_ref: best?.evidence_ref ?? '',
  };

  const nextPkgCore = {
    image_ref: String(inPkg.image_ref !== undefined ? inPkg.image_ref : (prevPkg.image_ref || '')).trim().slice(0, 320),
    source_ref: String(inPkg.source_ref !== undefined ? inPkg.source_ref : (prevPkg.source_ref || '')).trim().slice(0, 320),
    launch_cmd_ref: String(inPkg.launch_cmd_ref !== undefined ? inPkg.launch_cmd_ref : (prevPkg.launch_cmd_ref || '')).trim().slice(0, 400),
    package_path: String(inPkg.package_path !== undefined ? inPkg.package_path : (prevPkg.package_path || '')).trim().slice(0, 320),
    checksum_sha256: String(inPkg.checksum_sha256 !== undefined ? inPkg.checksum_sha256 : (prevPkg.checksum_sha256 || '')).trim().slice(0, 200),
  };
  const prevPkgDigest = String(prevPkg.package_digest || computePackageDigest(prevPkg));
  const nextPkgDigest = computePackageDigest(nextPkgCore);
  const pkgChanged = Boolean(sameBinding && prevPkgDigest && nextPkgDigest && prevPkgDigest !== nextPkgDigest);

  // M05: Archive superseded package & its old proofs whenever package identity changes!
  const nextHistory = pkgChanged
    ? [
        ...prevHistory.slice(-9),
        {
          package_digest: prevPkgDigest,
          repro_package: prevPkg,
          independent_repro: prevRep,
          stability_check: prevStab,
          archived_at: nowIso,
        },
      ]
    : prevHistory;

  const archivedReproRefs = new Set(
    nextHistory
      .filter(h => h.package_digest && h.package_digest !== nextPkgDigest)
      .map(h => String(h.independent_repro?.evidence_ref || '').trim())
      .filter(Boolean),
  );
  const archivedRunRefs = new Set(
    nextHistory
      .filter(h => h.package_digest && h.package_digest !== nextPkgDigest)
      .flatMap(h => (Array.isArray(h.stability_check?.runs) ? h.stability_check.runs : []).map(r => String(r.evidence_ref || '').trim()))
      .filter(Boolean),
  );

  // When package changed, NEVER silently inherit prior integrity/repro/stability confirmations!
  const rawReproEvidence = pkgChanged
    ? String(inRep.evidence_ref !== undefined ? inRep.evidence_ref : '').trim().slice(0, 320)
    : String(inRep.evidence_ref !== undefined ? inRep.evidence_ref : (prevRep.evidence_ref || '')).trim().slice(0, 320);
  const rawRunsInput = inStab.runs !== undefined ? inStab.runs : (pkgChanged ? [] : (prevStab.runs || []));
  const sanitizedStab = sanitizeStabilityRuns(rawRunsInput, workflow.objective_json, candMetrics);

  // Detect stale reuse of an archived package's proof against a changed package!
  const reusedOldReproRef = Boolean(rawReproEvidence && archivedReproRefs.has(rawReproEvidence));
  const reusedOldRunRef = sanitizedStab.runs.some(r => r.evidence_ref && archivedRunRefs.has(r.evidence_ref));
  const declaredPkgDigest = String(rawInput.verified_package_digest || inRep.bound_package_digest || '').trim();
  const digestExplicitlyStale = Boolean(declaredPkgDigest && nextPkgDigest && declaredPkgDigest !== nextPkgDigest);

  if (isComplete && (reusedOldReproRef || reusedOldRunRef || digestExplicitlyStale)) {
    ensure(
      false,
      'PACKAGE_CHANGED_REVERIFY_REQUIRED',
      '检测到交付包（镜像/源码/启动脚本/校验和）已变更，禁止沿用旧交付包的独立复现或稳态复测证据；请基于新交付包重新核验并提交新证据引用',
      409,
      { package_digest: nextPkgDigest, prev_package_digest: prevPkgDigest || null },
    );
  }

  const resetOnPkgChange = pkgChanged && (reusedOldReproRef || reusedOldRunRef || digestExplicitlyStale);
  const nextIntegrityChecked = resetOnPkgChange
    ? false
    : (inIntegrity !== undefined ? inIntegrity : (pkgChanged ? false : Boolean(prevPkg.integrity_checked)));
  const nextReproVerified = resetOnPkgChange
    ? false
    : (inReproVerified !== undefined ? inReproVerified : (pkgChanged ? false : Boolean(prevRep.verified)));
  const nextAccRepro = resetOnPkgChange
    ? false
    : (inAccRepro !== undefined ? inAccRepro : (pkgChanged ? false : Boolean(prevRep.accuracy_reproduced)));
  const nextReproEvidence = resetOnPkgChange ? '' : rawReproEvidence;
  const effectiveRuns = resetOnPkgChange ? [] : sanitizedStab.runs;
  const effectiveStab = resetOnPkgChange ? sanitizeStabilityRuns([], workflow.objective_json, candMetrics) : sanitizedStab;

  // M06: Bind deviation confirmation strictly to exact (objective + package_digest + runs) fingerprint!
  const prevStabFp = String(prevStab.stability_fingerprint || (prevStab.runs?.length
    ? computeStabilityFingerprint({ objectiveVersion: workflow.objective_version, objective: workflow.objective_json, pkg: prevPkg, runs: prevStab.runs })
    : ''));
  const liveStabArgs = {
    objectiveVersion: workflow.objective_version,
    objective: workflow.objective_json,
    pkg: nextPkgCore,
    runs: effectiveRuns,
  };
  const liveStabFp = computeStabilityFingerprint(liveStabArgs);
  const liveStabCanon = canonicalStabilityKey(liveStabArgs);
  const stabChanged = Boolean(sameBinding && prevStabFp && prevStabFp !== liveStabFp);
  const inDevFpRaw = String(inStab.deviation_confirmed_fingerprint || '').trim();
  const inDevKeyRaw = String(inStab.deviation_confirmed_key || '').trim();
  // Accept either exact server hex fingerprint OR exact canonical key (works over HTTP without WebCrypto)
  const inDevFp = inDevFpRaw || (inDevKeyRaw ? createHash('sha256').update(inDevKeyRaw).digest('hex').slice(0, 24) : '');
  const hasExplicitDevMatch = Boolean(
    (inDevFpRaw && inDevFpRaw === liveStabFp)
    || (inDevKeyRaw && inDevKeyRaw === liveStabCanon),
  );
  const nextConclusion = String(inStab.conclusion !== undefined ? inStab.conclusion : (pkgChanged ? '' : (prevStab.conclusion || ''))).trim().slice(0, 600);

  let nextAcceptDev = false;
  let nextDevConfirmedFp = null;
  if (!resetOnPkgChange && !pkgChanged) {
    if (inAcceptDev === true) {
      if ((inDevFpRaw || inDevKeyRaw) && !hasExplicitDevMatch) {
        if (isComplete && effectiveStab.computed?.stable_verdict === 'regressed') {
          ensure(
            false,
            'DEVIATION_CONFIRMATION_STALE',
            '复测数据或交付包已发生变化，先前针对旧数据的偏差确认已失效，请核对最新最差轮指标与偏差说明后重新勾选确认',
            409,
            { expected_fingerprint: liveStabFp, provided_fingerprint: inDevFp },
          );
        }
        nextAcceptDev = false;
        nextDevConfirmedFp = null;
      } else if (stabChanged && prevStab.accept_deviation === true && !hasExplicitDevMatch) {
        // M06: Runs changed after prior deviation confirmation -> require fresh explicit fingerprint binding!
        if (isComplete && effectiveStab.computed?.stable_verdict === 'regressed') {
          ensure(
            false,
            'DEVIATION_CONFIRMATION_STALE',
            '复测实测数值已变化，不可沿用先前偏差确认；请重新核对当前复测数据并附最新偏差指纹确认 (deviation_confirmed_fingerprint)',
            409,
            { expected_fingerprint: liveStabFp },
          );
        }
        nextAcceptDev = false;
        nextDevConfirmedFp = null;
      } else {
        nextAcceptDev = true;
        nextDevConfirmedFp = liveStabFp;
      }
    } else if (inAcceptDev === false) {
      nextAcceptDev = false;
      nextDevConfirmedFp = null;
    } else if (!stabChanged && prevStab.accept_deviation === true && (!prevStab.deviation_confirmed_fingerprint || prevStab.deviation_confirmed_fingerprint === liveStabFp)) {
      nextAcceptDev = true;
      nextDevConfirmedFp = liveStabFp;
    }
  } else if (pkgChanged && !resetOnPkgChange && inAcceptDev === true && (!(inDevFpRaw || inDevKeyRaw) || hasExplicitDevMatch)) {
    nextAcceptDev = true;
    nextDevConfirmedFp = liveStabFp;
  }

  const nextRevision = Number(prevObj.revision || 0) + 1;

  return {
    status: nextStatus,
    revision: nextRevision,
    dispatch_attempt: Number(base.dispatch_attempt || 0),
    last_dispatch_request_id: base.last_dispatch_request_id || null,
    last_dispatch_receipt: base.last_dispatch_receipt || null,
    objective_version: Number(workflow.objective_version),
    candidate_experiment_id: best?.experiment_id ? String(best.experiment_id) : (base.candidate_experiment_id || null),
    candidate_branch_key: best?.branch_key || base.candidate_branch_key || null,
    candidate_run_label: best?.run_label || base.candidate_run_label || '',
    candidate_metrics: candMetrics,
    owner_branch_key: String(rawInput.owner_branch_key || base.owner_branch_key || best?.branch_key || 'lead'),
    started_at: base.started_at || nowIso,
    started_by: base.started_by || actor.id,
    updated_at: nowIso,
    updated_by: actor.id,
    completed_at: nextStatus === 'completed' ? nowIso : null,
    completed_by: nextStatus === 'completed' ? actor.id : null,
    invalidated_reason: null,
    oversight_review: nextStatus === 'completed' ? null : (base.oversight_review || null),
    package_history: nextHistory,
    repro_package: {
      ...nextPkgCore,
      package_digest: nextPkgDigest,
      integrity_checked: nextIntegrityChecked,
      integrity_note: String(inPkg.integrity_note !== undefined ? inPkg.integrity_note : (pkgChanged ? '' : (prevPkg.integrity_note || ''))).trim().slice(0, 500),
    },
    independent_repro: {
      verified: nextReproVerified,
      clean_env_note: String(inRep.clean_env_note !== undefined ? inRep.clean_env_note : (pkgChanged ? '' : (prevRep.clean_env_note || ''))).trim().slice(0, 400),
      accuracy_reproduced: nextAccRepro,
      evidence_ref: nextReproEvidence,
      bound_package_digest: nextReproVerified || nextReproEvidence ? nextPkgDigest : '',
    },
    stability_check: {
      runs: effectiveRuns,
      computed: effectiveStab.computed,
      conclusion: nextConclusion,
      accept_deviation: nextAcceptDev,
      stability_fingerprint: liveStabFp,
      deviation_confirmed_fingerprint: nextDevConfirmedFp,
      bound_package_digest: effectiveRuns.length > 0 ? nextPkgDigest : '',
    },
    summary: String(rawInput.summary !== undefined ? rawInput.summary : (base.summary || '')).trim().slice(0, 800),
  };
}

// L13: Stamp a fresh unique summary_meta on EVERY control update that modifies last_summary
function withFreshSummaryMeta(rt, { text, source, workflow, branch, id = null, at = null }) {
  const nowIso = at || new Date().toISOString();
  return {
    ...(rt && typeof rt === 'object' ? rt : {}),
    summary_meta: {
      text: String(text || ''),
      source: String(source || 'control'),
      id: String(id || randomUUID()),
      objective_version: Number(workflow?.objective_version || 1),
      branch_epoch: Number(branch?.epoch || 1),
      stage: String(workflow?.stage || ''),
      at: nowIso,
    },
  };
}

// 1.3.102 -> 1.3.105: Preserve full untruncated Markdown report text (up to 6000 chars w/ newlines) + rolling 10-turn reply history
function appendBranchReplyHistory(rt, { text, source, at = null, tokens_delta = 0 }) {
  const full = String(text || '').replace(/\r\n/g, '\n').trim().slice(0, 6000);
  if (!full) return rt;
  const nowIso = at || new Date().toISOString();
  const next = { ...(rt && typeof rt === 'object' ? rt : {}) };
  next.last_full_reply = full;
  next.last_full_reply_at = nowIso;
  next.last_full_reply_source = String(source || 'milestone');
  const prev = Array.isArray(next.reply_history) ? next.reply_history : [];
  const lastEntry = prev[prev.length - 1];
  const entryText = full.slice(0, 3000);
  if (!lastEntry || lastEntry.text !== entryText) {
    next.reply_history = [
      ...prev.slice(-9),
      { at: nowIso, source: String(source || 'milestone'), text: entryText, tokens_delta: Number(tokens_delta || 0) },
    ];
  } else if (tokens_delta > 0) {
    next.reply_history = [
      ...prev.slice(0, -1),
      { ...lastEntry, at: nowIso, tokens_delta: Number(lastEntry.tokens_delta || 0) + Number(tokens_delta || 0) },
    ];
  }
  return next;
}

function formatMilestoneCheckpointSummary({
  branchKey,
  branchTitle,
  runLabel,
  summary,
  metric = null,
  objective = null,
  node = null,
  storageRoot = '',
  evidenceRef = '',
  harness = '',
}) {
  const raw = String(summary || '').replace(/\r\n/g, '\n').trim();
  const hasStructuredHeadings = /^#{2,3}\s+/m.test(raw);
  const parts = [];
  if (raw) parts.push(raw);

  // Append compact Markdown metric table if metric numbers were submitted and raw doesn't already contain a Markdown table
  const hasMetric = metric && typeof metric === 'object' && (
    metric.ttft_ms != null || metric.tpot_ms != null || metric.throughput_tps != null || metric.accuracy_ok != null
  );
  if (hasMetric && !/^\|.+\|/m.test(raw)) {
    const obj = objective && typeof objective === 'object' ? objective : {};
    const rows = [];
    if (metric.ttft_ms != null) {
      const target = obj.ttft_ms != null ? `≤ ${obj.ttft_ms} ms` : '—';
      const gap = obj.ttft_ms != null
        ? (Number(metric.ttft_ms) <= Number(obj.ttft_ms) ? '🟢 达标' : `🔴 超出 ${(Number(metric.ttft_ms) - Number(obj.ttft_ms)).toFixed(2)} ms`)
        : '—';
      rows.push(`| TTFT | ${metric.ttft_ms} ms | ${target} | ${gap} |`);
    }
    if (metric.tpot_ms != null) {
      const target = obj.tpot_ms != null ? `≤ ${obj.tpot_ms} ms` : '—';
      const gap = obj.tpot_ms != null
        ? (Number(metric.tpot_ms) <= Number(obj.tpot_ms) ? '🟢 达标' : `🔴 超出 ${(Number(metric.tpot_ms) - Number(obj.tpot_ms)).toFixed(2)} ms`)
        : '—';
      rows.push(`| TPOT | ${metric.tpot_ms} ms | ${target} | ${gap} |`);
    }
    if (metric.throughput_tps != null) {
      const target = obj.throughput_tps != null ? `≥ ${obj.throughput_tps} tok/s` : '—';
      const gap = obj.throughput_tps != null
        ? (Number(metric.throughput_tps) >= Number(obj.throughput_tps) ? '🟢 达标' : `🔴 差 ${(Number(obj.throughput_tps) - Number(metric.throughput_tps)).toFixed(2)} tok/s`)
        : '—';
      rows.push(`| 吞吐 | ${metric.throughput_tps} tok/s | ${target} | ${gap} |`);
    }
    if (metric.accuracy_ok != null) {
      rows.push(`| 精度 | ${metric.accuracy_ok ? '通过' : '未通过'} | ${obj.accuracy_gate || 'Golden 无回退'} | ${metric.accuracy_ok ? '🟢 达标' : '🔴 未通过'} |`);
    }
    if (rows.length) {
      parts.push(
        `### 📊 本轮实测指标与目标差距\n\n| 指标 | 当前实测 | 目标 | 状态/差距 |\n| --- | ---: | ---: | --- |\n${rows.join('\n')}`,
      );
    }
  }

  // Append structured footer if machine / storage / evidence metadata is available and not already covered
  const metaLines = [];
  if (branchKey) metaLines.push(`- **上报分支**：\`${branchKey}\`${branchTitle ? ` (${branchTitle})` : ''}${harness ? ` · ${String(harness).toUpperCase()}` : ''}${runLabel ? ` · ${runLabel}` : ''}`);
  if (node && !raw.includes(String(node))) metaLines.push(`- **当前算力机位**：\`${node}\``);
  if (storageRoot && !raw.includes(storageRoot)) metaLines.push(`- **远端落盘目录**：\`${storageRoot}/${branchKey || 'lead'}/\``);
  if (evidenceRef && !raw.includes(evidenceRef)) metaLines.push(`- **证据/复现材料**：\`${evidenceRef}\``);
  if (metaLines.length && !hasStructuredHeadings) {
    parts.push(`### 🖥️ 机位与证据索引\n\n${metaLines.join('\n')}`);
  } else if (evidenceRef && !raw.includes(evidenceRef)) {
    parts.push(`- **登记证据路径**：\`${evidenceRef}\``);
  }
  return parts.join('\n\n').slice(0, 7800);
}

/**
 * 1.3.105: Bridge tuning workflow milestones, lead orchestration reports, and key lifecycle transitions
 * into AgentMesh's native `bindings` + `runs` + `checkpoints` tables so `团队任务 > TASK-N > 进展`
 * (`阶段检查点`), `执行`, `任务检查点 (/task-logs)`, `总览`, and `日报` stay continuously up to date.
 * Never mutates `tasks.status` (which tuning workflow already manages authoritatively).
 */
export async function syncTuningCheckpointToTaskTx(cx, workflow, opts = {}) {
  const taskId = workflow?.task_id;
  if (!taskId) return null;
  const rawSummary = String(opts.summary || '').replace(/\r\n/g, '\n').replace(/\0/g, '').trim();
  if (!rawSummary) return null;

  try {
    const task = await one(
      `SELECT id, number, title, owner_id, assignee_id, status, epoch, active_run_id FROM tasks WHERE id=$1`,
      [taskId],
      cx,
    );
    if (!task) return null;

    const candidateMembers = [opts.memberId, workflow?.created_by, task.owner_id, task.assignee_id].filter(Boolean);
    let actorMember = null;
    for (const mid of candidateMembers) {
      const m = await one(`SELECT id, name, role FROM members WHERE id=$1`, [String(mid)], cx);
      if (m) {
        actorMember = m;
        break;
      }
    }
    if (!actorMember) return null;

    const ownerCandidate = workflow?.created_by || task.owner_id || actorMember.id;
    const runOwner = (await one(`SELECT id FROM members WHERE id=$1`, [String(ownerCandidate)], cx))?.id || actorMember.id;
    const source = ['web', 'mcp'].includes(String(opts.source || '')) ? String(opts.source) : 'mcp';
    const assurance = source === 'web' ? 'web_confirmed' : 'agent_attested';
    const nativeRef = `am-tuning:${workflow.id || taskId}:${opts.branchKey || 'lead'}`;

    const ensureBinding = async (memberId, ref) => {
      const existing = await one(
        `SELECT id, generation, policy FROM bindings
         WHERE task_id=$1 AND member_id=$2 AND state='active'
         ORDER BY (CASE WHEN native_session_ref=$3 THEN 0 ELSE 1 END), created_at DESC LIMIT 1`,
        [task.id, memberId, ref],
        cx,
      );
      if (existing) return existing;
      return one(
        `INSERT INTO bindings(task_id, member_id, native_session_ref, policy, policy_version, assurance)
         VALUES($1, $2, $3, $4, '1.1', $5) RETURNING id, generation, policy`,
        [task.id, memberId, ref, json(workPolicy), assurance],
        cx,
      );
    };

    const runOwnerBinding = await ensureBinding(runOwner, `am-tuning:${workflow.id || taskId}:lead`);
    const reporterBinding = actorMember.id === runOwner
      ? runOwnerBinding
      : await ensureBinding(actorMember.id, nativeRef);

    let run = task.active_run_id
      ? await one(`SELECT id, epoch, reported_state FROM runs WHERE id=$1 AND task_id=$2`, [task.active_run_id, task.id], cx)
      : null;
    if (!run) {
      const nextEpoch = Math.max(1, Number(task.epoch || 0) + 1);
      run = await one(
        `INSERT INTO runs(task_id, binding_id, member_id, epoch, reported_state, stage, last_reported_at, source)
         VALUES($1, $2, $3, $4, 'working', $5, now(), $6)
         ON CONFLICT (task_id, epoch) DO UPDATE SET last_reported_at=now()
         RETURNING id, epoch, reported_state`,
        [task.id, runOwnerBinding.id, runOwner, nextEpoch, String(opts.stage || '协同编排推进').slice(0, 120), source],
        cx,
      );
      await cx.query(
        `INSERT INTO run_bindings(task_id, run_id, binding_id, role) VALUES($1, $2, $3, 'reporter')
         ON CONFLICT (run_id, binding_id) DO NOTHING`,
        [task.id, run.id, runOwnerBinding.id],
      );
      await cx.query(
        `UPDATE tasks SET active_run_id=$2, epoch=$3, assignee_id=COALESCE(assignee_id, $4), updated_at=now() WHERE id=$1`,
        [task.id, run.id, run.epoch, runOwner],
      );
    }
    if (reporterBinding.id !== runOwnerBinding.id) {
      await cx.query(
        `INSERT INTO run_bindings(task_id, run_id, binding_id, role) VALUES($1, $2, $3, 'observer')
         ON CONFLICT (run_id, binding_id) DO NOTHING`,
        [task.id, run.id, reporterBinding.id],
      );
    }

    const stage = String(opts.stage || (opts.branchKey ? `阶段进展 · ${opts.branchKey}` : '主控编排进展')).slice(0, 120);
    const validStates = new Set(['working', 'paused', 'waiting_input', 'waiting_resource', 'waiting_external', 'waiting_review', 'completed', 'blocked', 'failed']);
    const reportedState = validStates.has(String(opts.reportedState || '')) ? String(opts.reportedState) : 'working';
    const kind = ['progress', 'blocked', 'final', 'handoff'].includes(String(opts.kind || ''))
      ? String(opts.kind)
      : (reportedState === 'paused' || reportedState === 'blocked' ? 'blocked' : 'progress');
    const summary = rawSummary.slice(0, 7800);

    // Deduplicate identical summary posted within the last 15 seconds for the same task
    const recentCp = await one(
      `SELECT id, body->>'summary' AS summary, created_at FROM checkpoints
       WHERE task_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [task.id],
      cx,
    );
    if (
      recentCp
      && recentCp.summary === summary
      && opts.allowDuplicate !== true
      && (Date.now() - new Date(recentCp.created_at).getTime()) < 15_000
    ) {
      return { id: recentCp.id, deduplicated: true };
    }

    const execCtx = {};
    if (opts.node) execCtx.target = String(opts.node).slice(0, 120);
    if (opts.workdir) execCtx.workdir = String(opts.workdir).slice(0, 260);
    if (opts.evidenceDir) execCtx.evidence_dir = String(opts.evidenceDir).slice(0, 260);
    if (Array.isArray(opts.cardIds) && opts.cardIds.length) execCtx.card_ids = opts.cardIds.map(String).slice(0, 16);
    if (opts.sessionUrl) execCtx.access_ref = String(opts.sessionUrl).slice(0, 260);

    const body = {
      kind,
      reported_state: reportedState,
      stage,
      summary,
      decisions: Array.isArray(opts.decisions) ? opts.decisions.map(s => String(s || '').trim()).filter(Boolean).slice(0, 8) : [],
      blockers: Array.isArray(opts.blockers) ? opts.blockers.map(s => String(s || '').trim()).filter(Boolean).slice(0, 8) : [],
      next_actions: Array.isArray(opts.nextActions) ? opts.nextActions.map(s => String(s || '').trim()).filter(Boolean).slice(0, 8) : [],
      evidence_refs: [],
      ...(Object.keys(execCtx).length ? { execution_context: execCtx } : {}),
      ...(opts.collaboration ? { collaboration: String(opts.collaboration).slice(0, 240) } : {}),
    };

    const createdAtOverride = opts.createdAt ? new Date(opts.createdAt) : null;
    const hasCustomTs = createdAtOverride && !Number.isNaN(createdAtOverride.getTime());
    const cp = hasCustomTs
      ? await one(
          `INSERT INTO checkpoints(task_id, run_id, binding_id, binding_generation, member_id, epoch, body, use_policy, source, created_at)
           VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id, created_at`,
          [task.id, run.id, reporterBinding.id, reporterBinding.generation, actorMember.id, run.epoch, json(body), json(reporterBinding.policy || workPolicy), source, createdAtOverride.toISOString()],
          cx,
        )
      : await one(
          `INSERT INTO checkpoints(task_id, run_id, binding_id, binding_generation, member_id, epoch, body, use_policy, source)
           VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, created_at`,
          [task.id, run.id, reporterBinding.id, reporterBinding.generation, actorMember.id, run.epoch, json(body), json(reporterBinding.policy || workPolicy), source],
          cx,
        );

    await cx.query(
      `UPDATE runs SET reported_state=$2, stage=$3, last_reported_at=GREATEST(COALESCE(last_reported_at, to_timestamp(0)), $4::timestamptz) WHERE id=$1`,
      [run.id, reportedState, stage, cp.created_at],
    );
    await event(cx, { id: actorMember.id, source }, 'run_reported', task.id, {
      run_id: run.id,
      epoch: run.epoch,
      checkpoint_id: cp.id,
      workflow_id: workflow.id || null,
      branch_key: opts.branchKey || null,
    }, reporterBinding.id);
    return cp;
  } catch (err) {
    console.warn('[tuning] syncTuningCheckpointToTaskTx non-fatal error:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

// L04: Unified stop-pending / stopping-lease check shared across ALL activation, dispatch & config entries
async function assertBranchNotStopping(cx, workflowId, branch, actionLabel = '此操作') {
  const stoppingOwn = await many(
    `SELECT id, server_id, die_id FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state='stopping'`,
    [workflowId, branch.branch_key],
    cx,
  );
  const stopPending = Boolean(
    branch.runtime_context_json?.stop_pending === true
    || branch.runtime_context_json?.stop_wait?.job_id
    || stoppingOwn.length > 0,
  );
  if (stopPending) {
    const jobHint = branch.runtime_context_json?.stop_wait?.job_id
      ? `（待外部作业 ${branch.runtime_context_json.stop_wait.job_id} 确认退出）`
      : '';
    ensure(
      false,
      'STOP_CONFIRMATION_PENDING',
      `分支 ${branch.branch_key} 尚有 ${stoppingOwn.length} 张停止确认中卡位${jobHint}，禁止通过「${actionLabel}」重新激活或派发；请待设备端停机回执确认或完成核对放卡`,
      409,
    );
  }
}

// L05: Durably quarantine a stale (heartbeat-expired) external job & its leases BEFORE returning a commit-and-throw 409!
async function persistStaleJobQuarantineTx(cx, workflow, actor, branch, ejState, actionLabel) {
  const nowIso = new Date().toISOString();
  const frozen = await many(
    `UPDATE tuning_leases SET state='quarantined', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND state IN ('active','stopping') RETURNING *`,
    [workflow.id, branch.branch_key],
    cx,
  );
  const qReason = `外部实验作业 ${ejState.job_id} 心跳超时失联，在「${actionLabel}」时已自动隔离并冻结 ${frozen.length} 张卡位，请先现场核查并执行「核对放卡」`;
  const prevEj = branch.runtime_context_json?.external_job || {};
  const nextRt = withFreshSummaryMeta(
    {
      ...(branch.runtime_context_json || {}),
      stop_unverified: true,
      external_job: { ...prevEj, status: 'stale', updated_at: nowIso },
    },
    { text: qReason, source: 'control:stale_job_quarantine', workflow, branch, at: nowIso },
  );
  delete nextRt.stop_pending;
  delete nextRt.stop_wait;
  const frozenSteps = freezeRunningSteps(branch.step_flow_json, qReason);
  await cx.query(
    `UPDATE tuning_branches
     SET status='quarantined', epoch=epoch+1, quarantine_reason=$2, step_flow_json=$4, runtime_context_json=$5, last_summary=$3, updated_at=now()
     WHERE id=$1`,
    [branch.id, qReason, qReason, JSON.stringify(frozenSteps), JSON.stringify(nextRt)],
  );
  await emitTuningEvent(cx, workflow, actor.id, branch.branch_key, 'branch_quarantined',
    `失联外部作业自动隔离 (${branch.branch_key} · ${ejState.job_id})：冻结 ${frozen.length} 张卡位`,
    { action: actionLabel, job_id: ejState.job_id, quarantined_count: frozen.length, reason: qReason });
  return {
    __commitError: {
      code: 'EXTERNAL_JOB_STALE',
      message: qReason,
      status: 409,
      details: { branch_key: branch.branch_key, job_id: ejState.job_id, quarantined_count: frozen.length },
    },
  };
}

// K10 & L12: Only flag declarative, affirmative, un-negated, non-interrogative overbroad lead claims
function hasUnnegatedOverbroadClaim(leadText) {
  const raw = String(leadText || '').trim();
  if (!raw) return false;
  const clauses = raw.match(/[^。！？!?\n；;，,]+[。！？!?\n；;，,]*/g) || [raw];
  const claimRe = /(三项均领先|三项全部领先|全部领先|全面领先|各项均领先|各项均最优|三项指标均最优|全指标领先|全面优于)/g;
  const negPrefixRe = /(并非|不是|并不|并未|未能|没有|未|不|非|不可|不能|切勿|不要|勿|拒绝|否认|无|若|如果|假如|假设|是否|能否|到底|究竟|是不是|有没有|算不算|难道|宣称|所谓|误称|切忌|反驳|纠正|不代表|不等同于)[^。！？!?\n；;，,]{0,14}$/;
  const negOrQuestionSuffixRe = /^[^。！？!?\n；;，,]{0,12}(吗|么|呢|\?|？|不成立|失实|有误|不对|错误|存疑|待核实|仅为假设)/;
  for (const clauseRaw of clauses) {
    const clause = clauseRaw.trim();
    if (!clause) continue;
    // L12: Any interrogative clause ending with ?/？ or asking a question is NOT a declarative claim!
    if (/[?？]$/.test(clause)) continue;
    claimRe.lastIndex = 0;
    let m;
    while ((m = claimRe.exec(clause)) !== null) {
      const before = clause.slice(0, m.index);
      const after = clause.slice(m.index + m[0].length);
      if (negPrefixRe.test(before) || negOrQuestionSuffixRe.test(after)) continue;
      return true;
    }
  }
  return false;
}

// K02: Unified lease transition helper for pause / cancel / auto-converge — respects active & stale external jobs!
async function transitionBranchLeasesOnStop(cx, workflowId, branch, { hasInFlightLlm = false, mode = 'pause', reason = '' } = {}) {
  const ejState = inspectExternalJobState(branch);
  const nowIso = new Date().toISOString();
  const activeLeases = await many(
    `SELECT * FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state='active' ORDER BY server_id, die_id FOR UPDATE`,
    [workflowId, branch.branch_key],
    cx,
  );
  const existingStopping = await many(
    `SELECT * FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state='stopping' ORDER BY server_id, die_id FOR UPDATE`,
    [workflowId, branch.branch_key],
    cx,
  );
  // Lost-contact external job -> quarantine leases immediately; NEVER release unverified dies!
  if (ejState.stale && (activeLeases.length > 0 || existingStopping.length > 0)) {
    const quarantined = await many(
      `UPDATE tuning_leases SET state='quarantined', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND state IN ('active','stopping') RETURNING *`,
      [workflowId, branch.branch_key],
      cx,
    );
    return {
      released: [],
      stopping: [],
      quarantined,
      stale_job_quarantined: true,
      job_id: ejState.job_id,
      stop_wait: null,
      quarantine_reason: `外部实验作业 ${ejState.job_id} 心跳超时失联，拒绝提前放卡，已自动隔离冻结 ${quarantined.length} 张卡位待现场核查（${reason || mode}）`,
    };
  }
  // Live external job OR live LLM turn -> move active leases to 'stopping' and track (branch, job_id, lease_generations)!
  if (ejState.active || hasInFlightLlm || existingStopping.length > 0) {
    const newlyStopping = activeLeases.length
      ? await many(
          `UPDATE tuning_leases SET state='stopping', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND state='active' RETURNING *`,
          [workflowId, branch.branch_key],
          cx,
        )
      : [];
    const allStopping = [...existingStopping, ...newlyStopping];
    const stopWait = allStopping.length || ejState.active
      ? {
          branch_key: branch.branch_key,
          job_id: ejState.active ? ejState.job_id : (branch.runtime_context_json?.stop_wait?.job_id || null),
          llm_stop_pending: Boolean(hasInFlightLlm || branch.runtime_context_json?.stop_wait?.llm_stop_pending),
          lease_generations: allStopping.map(l => ({ id: l.id, server_id: l.server_id, die_id: l.die_id, generation: Number(l.generation || 1) })),
          requested_at: nowIso,
          requested_epoch: Number(branch.epoch || 1) + 1,
          mode,
        }
      : null;
    return {
      released: [],
      stopping: allStopping,
      quarantined: [],
      stale_job_quarantined: false,
      job_id: ejState.active ? ejState.job_id : null,
      stop_wait: stopWait,
    };
  }
  // Safe to release only when NO LLM turn, NO active external job, NO stale external job, and NO stopping leases!
  const released = await releaseBranchLeases(cx, workflowId, branch.branch_key, { includeQuarantined: false });
  return {
    released,
    stopping: [],
    quarantined: [],
    stale_job_quarantined: false,
    job_id: null,
    stop_wait: null,
  };
}

function pickBestCandidateFromRows(rows, objective, objectiveVersion) {
  const scored = [];
  for (const r of rows) {
    if (!isValidEvidenceRef(r.evidence_ref)) continue;
    if (isExploratoryConfig(r.config_json)) continue;
    const candidate = {
      ttft_ms: r.ttft_ms == null ? null : Number(r.ttft_ms),
      tpot_ms: r.tpot_ms == null ? null : Number(r.tpot_ms),
      throughput_tps: r.throughput_tps == null ? null : Number(r.throughput_tps),
      accuracy_ok: r.accuracy_ok === true,
      accuracy_note: r.accuracy_note || '',
      objective_version: Number(r.objective_version),
      stale_for_objective: false,
      evidence_ref: String(r.evidence_ref || '').trim(),
      scope: String(r.config_json?.scope || ''),
    };
    if (!isMetricWithinBounds(candidate)) continue;
    const ev = evaluateGoalMet(objective, candidate, objectiveVersion);
    scored.push({ row: r, candidate, ev });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => {
    // 1. Feasible (all hard constraints + accuracy met) ALWAYS strictly beats infeasible!
    if (a.ev.met !== b.ev.met) return a.ev.met ? -1 : 1;
    // 2. Among infeasible candidates, prefer more satisfied hard constraints first
    if (!a.ev.met && a.ev.satisfied_count !== b.ev.satisfied_count) {
      return b.ev.satisfied_count - a.ev.satisfied_count;
    }
    // 3. Primary objective: higher throughput, then lower TPOT, then lower TTFT, then deterministic timestamp/ID
    const tpsA = a.candidate.throughput_tps ?? -1;
    const tpsB = b.candidate.throughput_tps ?? -1;
    if (tpsA !== tpsB) return tpsB - tpsA;
    const tpotA = a.candidate.tpot_ms ?? 1e9;
    const tpotB = b.candidate.tpot_ms ?? 1e9;
    if (tpotA !== tpotB) return tpotA - tpotB;
    const ttftA = a.candidate.ttft_ms ?? 1e9;
    const ttftB = b.candidate.ttft_ms ?? 1e9;
    if (ttftA !== ttftB) return ttftA - ttftB;
    return String(a.row.created_at || '').localeCompare(String(b.row.created_at || ''))
      || String(a.row.id || '').localeCompare(String(b.row.id || ''));
  });
  const best = scored[0];
  return {
    ttft_ms: best.candidate.ttft_ms,
    tpot_ms: best.candidate.tpot_ms,
    throughput_tps: best.candidate.throughput_tps,
    accuracy_ok: true,
    accuracy_note: best.candidate.accuracy_note,
    evidence_ref: best.candidate.evidence_ref,
    scope: best.candidate.scope,
    experiment_id: best.row.id,
    branch_key: best.row.branch_key,
    run_label: best.row.run_label,
    objective_version: Number(objectiveVersion),
    stale_for_objective: false,
    updated_at: new Date(best.row.created_at || Date.now()).toISOString(),
  };
}

async function fetchEligibleExperiments(cx, workflowId, objectiveVersion) {
  return many(
    `SELECT e.*
     FROM tuning_experiments e
     JOIN tuning_branches b ON b.workflow_id = e.workflow_id AND b.branch_key = e.branch_key
     WHERE e.workflow_id = $1
       AND e.objective_version = $2
       AND e.stale_for_objective = false
       AND b.track <> 'track_fast'
       AND b.status NOT IN ('quarantined', 'queued')
       AND NOT (b.track = 'track_formal' AND b.design_ready = false)
       AND COALESCE((b.runtime_context_json->>'never_started')::boolean, false) = false
       AND NOT EXISTS (
         SELECT 1 FROM tuning_leases l
         WHERE l.workflow_id = b.workflow_id AND l.branch_key = b.branch_key AND l.state = 'quarantined'
       )
       AND e.accuracy_ok = true
       AND COALESCE(e.config_json->>'scope', '') <> 'exploratory'
       AND COALESCE((e.config_json->>'exploratory')::boolean, false) = false
       AND COALESCE((e.config_json->>'acceptance_eligible')::boolean, true) = true
       AND COALESCE((e.config_json->>'is_reference_baseline')::boolean, false) = false
       AND length(trim(COALESCE(e.evidence_ref, ''))) >= 3
       AND trim(COALESCE(e.evidence_ref, '')) <> 'baseline-init'
     ORDER BY e.created_at ASC, e.id ASC`,
    [workflowId, objectiveVersion],
    cx,
  );
}

async function recomputeCurrentBest(cx, workflowId, objectiveVersion, objective) {
  const rows = await fetchEligibleExperiments(cx, workflowId, objectiveVersion);
  return pickBestCandidateFromRows(rows, objective, objectiveVersion);
}

// J09 & K07 & K10: Server-authoritative per-metric leader, baseline & negation-aware narrative conflict check over ALL unpaged eligible experiments!
function buildServerMetricComparison(eligibleRows, workflow, branches) {
  const snapshot = ['waiting_review', 'completed'].includes(workflow.status) && workflow.delivery_review_json?.snapshot;
  const activeBest = (snapshot ? snapshot.candidate : workflow.current_best_json) || {};
  const candidate = eligibleRows.find(r => String(r.id) === String(activeBest.experiment_id));
  if (!candidate) return null;
  const cohortTuple = {
    scope: candidate.config_json?.scope ?? null,
    protocol_id: candidate.config_json?.protocol_id ?? null,
    workload_id: candidate.config_json?.workload_id ?? null,
    c1: candidate.config_json?.c1 ?? null,
  };
  const cohortKey = (r) => JSON.stringify([r.config_json?.scope, r.config_json?.protocol_id, r.config_json?.workload_id, r.config_json?.c1]);
  const comparable = eligibleRows.filter(r => cohortKey(r) === cohortKey(candidate));
  if (comparable.length < 2) return null;
  const metrics = [
    { key: 'ttft_ms', name: 'TTFT', unit: 'ms', direction: 1 },
    { key: 'tpot_ms', name: 'TPOT', unit: 'ms', direction: 1 },
    { key: 'throughput_tps', name: '吞吐', unit: 'tok/s', direction: -1 },
  ];
  const leaders = [];
  const conflicts = [];
  for (const m of metrics) {
    const valid = comparable.filter(r => r[m.key] != null && Number.isFinite(Number(r[m.key])));
    if (valid.length < 2 || candidate[m.key] == null) continue;
    const leader = valid.reduce((a, b) => m.direction * (Number(a[m.key]) - Number(b[m.key])) <= 0 ? a : b);
    const differs = Number(leader[m.key]) !== Number(candidate[m.key]);
    const entry = {
      key: m.key,
      name: m.name,
      unit: m.unit,
      leader_experiment_id: leader.id,
      leader_branch_key: leader.branch_key,
      leader_run_label: leader.run_label,
      leader_value: Number(leader[m.key]),
      leader_evidence_ref: String(leader.evidence_ref || ''),
      candidate_value: Number(candidate[m.key]),
      differs,
    };
    leaders.push(entry);
    if (differs) conflicts.push(entry);
  }
  const baseRow = comparable.find(r => r.config_json?.is_baseline === true || String(r.id) === String(workflow.baseline_json?.experiment_id));
  const baseline = baseRow ? {
    experiment_id: baseRow.id,
    run_label: baseRow.run_label,
    ttft_ms: baseRow.ttft_ms == null ? null : Number(baseRow.ttft_ms),
    tpot_ms: baseRow.tpot_ms == null ? null : Number(baseRow.tpot_ms),
    throughput_tps: baseRow.throughput_tps == null ? null : Number(baseRow.throughput_tps),
    evidence_ref: String(baseRow.evidence_ref || ''),
  } : null;
  const leadBranch = branches.find(b => b.role === 'master');
  const leadText = String(leadBranch?.last_summary || '');
  const overbroadClaim = Boolean(conflicts.length > 0 && hasUnnegatedOverbroadClaim(leadText));
  return {
    candidate_experiment_id: candidate.id,
    candidate_run_label: candidate.run_label,
    candidate_protocol_id: cohortTuple.protocol_id,
    cohort: cohortTuple,
    baseline,
    comparable_count: comparable.length,
    leaders,
    conflicts,
    overbroad_narrative_conflict: overbroadClaim,
    warning: overbroadClaim
      ? `检测到主控摘要宣称全面领先，但实测 ${conflicts.map(c => `${c.name}(${c.leader_run_label} ${Number(c.leader_value.toFixed(3))}${c.unit} 优于 ${candidate.run_label} ${Number(c.candidate_value.toFixed(3))}${c.unit})`).join('、')} 未领先，请以原始实测为准。`
      : conflicts.length > 0
        ? `${candidate.run_label} 的 ${conflicts.map(c => c.name).join('、')} 并非单项最优（${conflicts.map(c => `${c.name} 最优为 ${c.leader_run_label} ${Number(c.leader_value.toFixed(3))}${c.unit}`).join('；')}）。`
        : '',
  };
}

// H07 & I07 & K01: Single authoritative server-side acceptance eligibility summary + deterministic facts fingerprint!
async function computeAcceptanceEligibility(cx, workflowId, objectiveVersion) {
  const row = await one(
    `SELECT
       count(*) FILTER (
         WHERE e.stale_for_objective = false
           AND b.track <> 'track_fast'
           AND b.status NOT IN ('quarantined', 'queued')
           AND NOT (b.track = 'track_formal' AND b.design_ready = false)
           AND COALESCE((b.runtime_context_json->>'never_started')::boolean, false) = false
           AND NOT EXISTS (
             SELECT 1 FROM tuning_leases l
             WHERE l.workflow_id = b.workflow_id AND l.branch_key = b.branch_key AND l.state = 'quarantined'
           )
           AND e.accuracy_ok = true
           AND COALESCE(e.config_json->>'scope', '') <> 'exploratory'
           AND COALESCE((e.config_json->>'exploratory')::boolean, false) = false
           AND COALESCE((e.config_json->>'acceptance_eligible')::boolean, true) = true
           AND COALESCE((e.config_json->>'is_reference_baseline')::boolean, false) = false
           AND length(trim(COALESCE(e.evidence_ref, ''))) >= 3
           AND trim(COALESCE(e.evidence_ref, '')) <> 'baseline-init'
       )::int AS verified_count,
       count(*) FILTER (
         WHERE b.track = 'track_fast'
            OR COALESCE(e.config_json->>'scope', '') = 'exploratory'
            OR COALESCE((e.config_json->>'exploratory')::boolean, false) = true
       )::int AS exploratory_count,
       count(*)::int AS total_in_version,
       COALESCE(max(e.created_at)::text, '') AS max_exp_ts,
       COALESCE(string_agg(
         CASE WHEN e.stale_for_objective = false
           AND b.track <> 'track_fast'
           AND b.status NOT IN ('quarantined', 'queued')
           AND NOT (b.track = 'track_formal' AND b.design_ready = false)
           AND COALESCE((b.runtime_context_json->>'never_started')::boolean, false) = false
           AND NOT EXISTS (
             SELECT 1 FROM tuning_leases l
             WHERE l.workflow_id = b.workflow_id AND l.branch_key = b.branch_key AND l.state = 'quarantined'
           )
           AND e.accuracy_ok = true
           AND COALESCE(e.config_json->>'scope', '') <> 'exploratory'
           AND COALESCE((e.config_json->>'exploratory')::boolean, false) = false
           AND COALESCE((e.config_json->>'acceptance_eligible')::boolean, true) = true
           AND COALESCE((e.config_json->>'is_reference_baseline')::boolean, false) = false
           AND length(trim(COALESCE(e.evidence_ref, ''))) >= 3
           AND trim(COALESCE(e.evidence_ref, '')) <> 'baseline-init'
         THEN e.id::text || ':' || COALESCE(e.ttft_ms::text,'') || ':' || COALESCE(e.throughput_tps::text,'') || ':' || COALESCE(e.accuracy_ok::text,'')
         END, ',' ORDER BY e.created_at ASC, e.id::text ASC
       ), '') AS verified_sig
     FROM tuning_experiments e
     JOIN tuning_branches b ON b.workflow_id = e.workflow_id AND b.branch_key = e.branch_key
     WHERE e.workflow_id = $1 AND e.objective_version = $2`,
    [workflowId, objectiveVersion],
    cx,
  );
  const verified_count = Number(row?.verified_count || 0);
  const exploratory_count = Number(row?.exploratory_count || 0);
  const total_in_version = Number(row?.total_in_version || 0);
  const eligibility_fingerprint = `v${objectiveVersion}|vc${verified_count}|ec${exploratory_count}|tot${total_in_version}|ts:${row?.max_exp_ts || ''}|sig:${row?.verified_sig || ''}`;
  return {
    objective_version: Number(objectiveVersion),
    verified_count,
    exploratory_count,
    excluded_count: Math.max(0, total_in_version - verified_count),
    total_in_version,
    eligibility_fingerprint,
  };
}

// H04 & H05: Single unified transactional withdrawal helper (strict submission_id + objective_version lock + deterministic best recompute!)
async function withdrawPendingDeliveryTx(cx, workflow, actor, { reason, expectedSubmissionId, expectedObjectiveVersion, branchKey = 'lead' }) {
  ensure(
    workflow.status === 'waiting_review' && workflow.delivery_review_json?.submission_id,
    'INVALID_STATE',
    '当前工作流不在待独立审核状态，无需撤回',
    409,
  );
  ensure(
    expectedSubmissionId != null && String(expectedSubmissionId).trim().length > 0,
    'EXPECTED_SUBMISSION_ID_REQUIRED',
    '撤回待审送审单必须携带操作者当前看到的送审单号 expected_submission_id，以防误撤新送审单',
    400,
  );
  ensure(
    expectedObjectiveVersion != null,
    'EXPECTED_VERSION_REQUIRED',
    '撤回待审送审单必须携带目标版本号 expected_objective_version',
    400,
  );
  ensure(
    String(expectedSubmissionId) === String(workflow.delivery_review_json.submission_id),
    'DELIVERY_SUBMISSION_CONFLICT',
    `该撤回请求所指送审单已过期（当前待审为 #${String(workflow.delivery_review_json.submission_id).slice(0, 8)} · 目标 v${workflow.objective_version}），已拦截以防误撤新单`,
    409,
    { current_submission_id: workflow.delivery_review_json.submission_id, current_objective_version: workflow.objective_version },
  );
  ensure(
    Number(expectedObjectiveVersion) === Number(workflow.objective_version),
    'OBJECTIVE_VERSION_CONFLICT',
    `当前目标已变更为 v${workflow.objective_version}（撤回请求基于 v${expectedObjectiveVersion}），已拦截旧撤回请求`,
    409,
  );
  const oldDr = workflow.delivery_review_json || {};
  const withdrawnDr = {
    ...oldDr,
    withdrawn_submission_id: oldDr.submission_id || null,
    submission_id: null,
    withdrawn: true,
    withdrawn_by: actor.id,
    withdrawn_reason: reason,
    withdrawn_at: new Date().toISOString(),
  };
  const refreshedBest = await recomputeCurrentBest(cx, workflow.id, workflow.objective_version, workflow.objective_json);
  const eligibleOnWithdraw = await fetchEligibleExperiments(cx, workflow.id, workflow.objective_version);
  const withdrawnStage = computeAuthoritativeRunningStage(eligibleOnWithdraw, workflow.objective_json, workflow.objective_version);
  const nextWf = await one(
    `UPDATE tuning_workflows
     SET status='running', stage=$4, delivery_review_json=$2,
         current_best_json=$3, updated_at=now()
     WHERE id=$1 RETURNING *`,
    [workflow.id, JSON.stringify(withdrawnDr), JSON.stringify(refreshedBest || {}), withdrawnStage],
    cx,
  );
  await cx.query(`UPDATE tasks SET status='in_progress', version=version+1, updated_at=now() WHERE id=$1`, [workflow.task_id]);
  await emitTuningEvent(cx, nextWf, actor.id, branchKey, 'delivery_withdrawn',
    `已撤回待审送审单 #${String(oldDr.submission_id || '').slice(0, 8)}（工作流与团队任务同步恢复运行并重算候选）`,
    { reason, withdrawn_submission_id: oldDr.submission_id || null, recomputed_best_label: refreshedBest?.run_label || null });
  return { workflow: nextWf, withdrawn_submission_id: oldDr.submission_id || null, recomputed_best: refreshedBest };
}

export function detectWaitCycle(openEdges, fromBranch, toBranch) {
  if (fromBranch === toBranch) return [fromBranch, toBranch];
  const adj = new Map();
  for (const edge of openEdges) {
    if (!adj.has(edge.from_branch)) adj.set(edge.from_branch, []);
    adj.get(edge.from_branch).push(edge.to_branch);
  }
  if (!adj.has(fromBranch)) adj.set(fromBranch, []);
  adj.get(fromBranch).push(toBranch);

  // Full DFS from toBranch to see if fromBranch is reachable (catches 2-node and 3+ node cycles).
  const visited = new Set();
  const stack = [[toBranch, [fromBranch, toBranch]]];
  while (stack.length) {
    const [node, path] = stack.pop();
    if (node === fromBranch) return path;
    if (visited.has(node)) continue;
    visited.add(node);
    for (const next of adj.get(node) || []) {
      if (next === fromBranch) return [...path, next];
      if (!visited.has(next)) stack.push([next, [...path, next]]);
    }
  }
  return null;
}

function buildOverlayBrief(workflow, taskNumber, branch, extra = {}, allBranches = []) {
  const obj = workflow.objective_json || {};
  const skills = Array.isArray(branch.skills_json) && branch.skills_json.length ? branch.skills_json : [branch.skill_ref];
  const cands = Array.isArray(workflow.candidate_resources_json) ? workflow.candidate_resources_json : [];
  const sessionProj = extra.session_project_path || branch.runtime_context_json?.session_project_path || branch.project_path;
  const hasNumericObj = obj.ttft_ms != null || obj.tpot_ms != null || obj.throughput_tps != null;
  const goalPrompt = String(obj.goal_prompt || '').trim();
  const workerBranches = (Array.isArray(allBranches) ? allBranches : []).filter(b => b.role !== 'master' && b.branch_key !== branch.branch_key);
  const isPureCoordinator = branch.role === 'master' && workerBranches.length > 0;
  const wfRules = resolveWorkflowRules(workflow, taskNumber);
  const branchRemoteDir = `${wfRules.storage_root}/${branch.branch_key}`;
  const parts = [
    `[AM·TASK-${taskNumber} · AgentMesh A2A 协作任务] ${workflow.title}`,
    `Workflow ID: ${workflow.id} | Task: TASK-${taskNumber}`,
    `执行 Harness: ${(branch.harness || 'dsh').toUpperCase()}${branch.llm_model ? ` (${branch.llm_model}${branch.reasoning_effort ? ` · 思考=${branch.reasoning_effort}` : ''})` : ''} | 角色: ${branch.role} | 轨道: ${branch.track} | 分支: ${branch.branch_key} (epoch ${branch.epoch})`,
    `大类 Project: ${branch.project_path}${sessionProj && sessionProj !== branch.project_path ? ` | 任务会话子目录: ${sessionProj}` : ''}`,
    `远端算力机统一数据落盘目录: ${branchRemoteDir}/ （任务根目录: ${wfRules.storage_root}/，所有编译/测试/复现/镜像/日志严禁乱放）`,
    `绑定 Skills: ${skills.join(', ')}`,
    ...(isPureCoordinator ? [
      '=== 【主控零代码纯编排与并行分裂铁律（最高优先级，覆盖一切执行型 Skill 步骤）】 ===',
      `1. 本工作流已配备 ${workerBranches.length} 个独立子任务执行器（见下方清单）。你作为主控（lead）严禁亲自 SSH 登录算力机、占卡、拉起推理容器、运行压测或编写/修改框架与算子源码！（仅当子任务因网络/私有仓受限通过 resource_fetch 求助时，主控可做只读代取中转并回复 tuning_answer，绝不借机接管实机实验。）`,
      '2. 自主合理分裂并行任务：对于允许分裂（allow_split=true）的父子任务，可按正交维度（如不同档位/不同瓶颈模块/框架 vs 算子）调用 `tuning_split_branch(workflow_id, parent_branch_key, shards=[{title, scope_contract, termination_criteria, preferred_servers, prompt}])` 动态拆分为并行子任务（严禁超 max_splits，严禁两个子任务干重复活或抢同一台卡），系统会自动在「主负责人 + 所有已接受备选委派人」之间均分派发！',
      '3. 日常派活与及时终止：通过 `tuning_dispatch_branch` 下发指令、`tuning_status` 跟踪进度；一旦某分裂子任务达成 `termination_criteria`、被其他分支从根因解决（冗余）、或连续无进展，立即调用 `tuning_terminate_branch` 剪枝释放卡位与省 Token！',
      '4. 主控必须立刻仲裁的 4 类条件：(a) 子任务间文件/卡位/结论冲突；(b) 子任务发出 `resource_fetch` / `network_blocked` 求助需代取中转；(c) 独立监管开出 `blocker` 或未闭环 `warning`；(d) 某分支连续 K 轮无收益或命中终止条件。',
      '5. 若目标子任务仍处于「待同事接收」，请先完成方案拆解并等待同事接收（同事接收后系统自动唤醒主控），严禁主控自己下场抢活！',
      `6. 【主控必报阶段检查点】：每完成一轮多分支汇总、关键指标对比、重大裁决或方案收敛，主控必须调用 \`tuning_report_milestone(workflow_id="${workflow.id}", branch_key="lead", run_label="<阶段名>", summary="<按 7 段规范 Markdown 汇总：最新测量数据表格/相比上一轮提升/距离目标差距/各分支算力机位与落盘路径/根因与发现/证据与复现清单/下一步计划>")\`，系统将自动同步至「整体进展汇报」与原生 \`团队任务 > TASK-${taskNumber} > 进展\`！`,
      `7. 【积极破局与自主修复责任（拒绝死板「行/不行」二元停滞）】：你是积极的技术总监，不是被动传话筒！子任务报任何环境、容器、依赖、编译、代码、精度或性能故障时，**严禁被动接受「不行」或把同一失败命令换台机原样复读**——必须质疑其前提假设、要求对照一手日志与同机正常样本做最小 Diff、给出**本质不同**的修复/绕行方向，或用 \`tuning_split_branch\` 派洁净上下文分片/不占卡离线任务并行破局！工程问题必须由团队自主修通；仅在穷尽 ≥ 2 种本质不同自愈方案后仍确属物理/外部账号权限/需求拍板边界时，才调用 \`tuning_ask(workflow_id="${workflow.id}", from_branch="lead", to_branch="human", kind="escalation", attempted_fixes=["方案1及实测报错","方案2及实测报错"], question="<事实+根因+可选决策>")\` 升级请求人工确认，严禁未落动作静默回 idle！`,
      '--- 当前子任务执行器清单 ---',
      ...workerBranches.map(wb => {
        const wSkills = Array.isArray(wb.skills_json) && wb.skills_json.length ? wb.skills_json.join(', ') : (wb.skill_ref || '未指定');
        const backups = Array.isArray(wb.backup_delegates_json) ? wb.backup_delegates_json : [];
        const accBackups = backups.filter(x => x.status === 'accepted').map(x => `@${x.member_id}(${x.agent_name || x.harness || '已就绪'})`);
        const pendBackups = backups.filter(x => x.status === 'pending_acceptance').map(x => `@${x.member_id}`);
        const splitDesc = wb.parent_branch_key
          ? `分裂自=${wb.parent_branch_key}`
          : wb.allow_split
            ? `可分裂(上限=${wb.max_splits || 2}${accBackups.length ? `, 已就位备选池=[${accBackups.join(',')}]` : ''}${pendBackups.length ? `, 待接收备选=[${pendBackups.join(',')}]` : ''})`
            : '不可分裂';
        const ownerDesc = wb.delegation_status === 'accepted'
          ? `同事 @${wb.assignee_member_id} 已接单（实例：${wb.target_agent_name || '已接入'} · 可直接派活）`
          : wb.delegation_status === 'pending_acceptance'
            ? `已邀请同事 @${wb.delegation_json?.to_member_id || '同事'} 待接收（接收后自动通知主控，勿抢活）`
            : '主控本人实例（已就绪，可直接派活）';
        const scopeBit = wb.scope_contract ? ` | 独占范围=${wb.scope_contract.slice(0, 120)}` : '';
        const termBit = wb.termination_criteria ? ` | 终止条件=${wb.termination_criteria.slice(0, 90)}` : '';
        return `- branch_key="${wb.branch_key}" | ${wb.title} | 角色=${wb.role} | Harness=${String(wb.harness || 'dsh').toUpperCase()} | 状态=${wb.status} | ${splitDesc} | ${ownerDesc}${scopeBit}${termBit} | Skills=[${wSkills}]`;
      }),
    ] : branch.role !== 'master' ? [
      '=== 【子任务执行器：完全自主工程排障修复 + A2A 隔离防冲突规范】 ===',
      `- 你是主控 lead 编排下的独立资深工程执行体（workflow_id="${workflow.id}", branch_key="${branch.branch_key}"${branch.parent_branch_key ? `, 父任务="${branch.parent_branch_key}"` : ''}）。`,
      `- ★ 自主修复第一原则（拒绝死板僵化）：默认规则是安全护栏而非死板流程图！凡在不干扰他人真实高算力计算、不泄密、规范落盘、不造假 4 条红线之内，遇到任何未预见的容器、环境、驱动、依赖、编译、网络、框架、算子、精度或脚本问题，必须自主按「一手取证 → 对照同机正常样本 Diff → 修改参数/补丁/环境/策略实测验证 → 同假设失败 2 次必须推翻换全新维度」主动修通或创造性绕行，严禁机械复读同一失败命令或遇障躺平！`,
      ...(branch.scope_contract ? [`- ★ 独占任务范围（严禁越界抢其他分支的活或改他人文件）：${branch.scope_contract}`] : []),
      ...(branch.termination_criteria ? [`- ★ 明确终止条件（满足即停并汇报，绝不盲目空转烧 Token）：${branch.termination_criteria}`] : []),
      `- ★ 文件与算力防互踩：所有实验产物严格写在独立目录 \`${sessionProj}\` 与独立远端目录（建议 Git 分支 \`am/task-${taskNumber}/${branch.branch_key}\`）；切勿碰同机其他分支已占用的 NPU 卡位。`,
      `- ★ 跨容器网络/私有仓/Docker 代取求助（A2A 高效协作）：若你所在容器受网络、私有 GitHub 仓权限、Docker 拉取或缺少 SSH 凭据/本地资料限制，严禁反复无效重试或干等卡死！请立即调用 \`tuning_ask(workflow_id="${workflow.id}", from_branch="${branch.branch_key}", to_branch="lead", kind="resource_fetch", resource_hint="<仓库/镜像/文件路径>", question="<需要主控代取什么内容>")\`，主控获取后会立刻通过 \`tuning_answer\` 回传给你！`,
      `- ★ 冲突仲裁与规范 7 段 Markdown 汇报：遇到跨分支依赖/文件冲突时调用 \`tuning_ask(..., kind="conflict_arbitration", to_branch="lead")\`；每完成一个阶段成果、实测实验、或连续 2 轮无新进展时，必须立即调用 \`tuning_report_milestone(workflow_id="${workflow.id}", branch_key="${branch.branch_key}", run_label="<本轮标签>", summary="<按 7 段 Markdown 规范：最新测量数据表格 / 相比上一轮提升 / 距离目标差距 / 当前算力机位与落盘路径 / 根因与发现 / 证据与复现清单 / 下一步计划>", metric={...}, evidence_ref="<证据路径>")\` 汇报主控并同步原生任务进展，严禁静默结束不汇报！`,
    ] : []),
    ...(goalPrompt ? [`自然语言任务目标与指令 (v${workflow.objective_version}):\n${goalPrompt}`] : []),
    ...(hasNumericObj
      ? [`量化验收目标 (v${workflow.objective_version}): TTFT<=${obj.ttft_ms ?? '-'}ms, TPOT<=${obj.tpot_ms ?? '-'}ms, TPS>=${obj.throughput_tps ?? '-'}, 精度=${obj.accuracy_gate || 'Golden无回退'}`]
      : (goalPrompt ? [`验收说明 (v${workflow.objective_version}): ${obj.accuracy_gate || '按自然语言任务目标与实测/交付证据核验'}`] : [`目标 (v${workflow.objective_version}): TTFT<=${obj.ttft_ms ?? '-'}ms, TPOT<=${obj.tpot_ms ?? '-'}ms, TPS>=${obj.throughput_tps ?? '-'}, 精度=${obj.accuracy_gate || 'Golden无回退'}`])),
    ...(resolveDeliveryKind(workflow, obj) === 'file_artifact'
      ? ['执行环境边界: 本地离线/通用文件任务（无远端算力池），严格在允许的本地目录内完成读写、修复与可复验验证，禁止擅自联网或登录外部机器']
      : workflow.model_name && !String(workflow.model_name).startsWith('自动探测')
        ? [`指定模型/框架栈: ${workflow.model_name} / ${workflow.framework_name}`]
        : isPureCoordinator
          ? ['环境与技术栈: 未固定写死，请通过 `tuning_dispatch_branch` 委派子任务执行器登录目标机器自动探测硬件架构、权重路径与推理栈并回报主控']
          : ['环境与技术栈: 未固定写死，请直接登录目标机器自动探测硬件架构、权重路径、现有推理框架/工具链后自主制定最优方案']),
    ...(resolveDeliveryKind(workflow, obj) === 'file_artifact'
      ? []
      : [`候选共享算力池: ${cands.length ? cands.map(c => `${c.label}(${c.node})`).join(' → ') : workflow.hardware_profile}（动态按需借用、完成立即释放；遇他人抢卡自动切换池内备机）`]),
    ...(cands.length ? [
      `★ 受保护算力登录工具（已从 AgentMesh 资源池自动下发至当前工作目录 \`${COMPUTE_ENV_DIR_NAME}/\`，免向人工索要密码或堡垒机凭据；已 .gitignore 隔离且 stdout/stderr 自动脱敏，严禁读取/打印 \`${COMPUTE_ENV_DIR_NAME}/pool.json\` 明文！）：`,
      `  - 查看本任务已授权候选机清单：\`node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs --list\``,
      `  - SSH 远端执行（自动走堡垒机/跳板机/密码/私钥及免 known_hosts 交互）：\`node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs <主机标签如 BAAI-178> -- "<远端命令>"\``,
      `  - 文件上传/下载：\`node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs <主机标签> --upload <本地路径> <远端路径>\` / \`--download <远端路径> <本地路径>\``,
      `  - 若提示目录缺失或资源池密码已更新，请直接调用 MCP \`tuning_sync_compute_env(workflow_id="${workflow.id}", branch_key="${branch.branch_key}")\` 刷新算力凭据，切勿因缺凭据卡死或索要明文密码。`,
    ] : []),
    `当前临时借用卡位: ${(branch.dies_json || []).length ? branch.dies_json.map(d => `${d.server}:Die${d.die}`).join(', ') : '未占卡（按需临时申请）'}`,
    `约束: 预设模式=${branch.agents_preset_mode || 'overlay'}（默认仅会话叠加态，不修改基线 ${FORBIDDEN_MUTATIONS.join('/')}）。无硬性 Token 断电上限；连续无进展达阈值先报主控复核。`,
    `=== 【主控默认协作、算力调度与落盘规则 (r${wfRules.version})】 ===\n${wfRules.rules}`,
  ];
  if (branch.agents_preset_text) {
    parts.push(`--- 本次任务 AGENTS 预设指令 ---\n${branch.agents_preset_text.slice(0, 2000)}`);
  }
  if (branch.track === 'track_fast') {
    parts.push('轨道规则 (Track-Fast): 允许单卡隔离沙箱快速原型 + 最小 Golden/micro-bench 验证，严禁改写框架主线或宣称生产可合入。');
  } else if (branch.track === 'track_formal') {
    parts.push(`轨道规则 (Track-Formal): 正式集成前需确认 DESIGN_READY=${branch.design_ready ? '已就绪' : '待前置评审'}，并满足精度与性能全量验收。`);
  }
  if (extra.note) parts.push(`调度指令说明: ${extra.note}`);
  // Lead-First Visibility + Strategy 2 (Token Discipline):
  // - Master (lead) sees ALL open non-blocking warnings across every branch for unified direction control.
  // - Subtasks see scoped warnings explicitly marked advisory (direction changes require Lead arbitration).
  if (Array.isArray(extra.open_warnings) && extra.open_warnings.length) {
    const header = branch.role === 'master'
      ? '--- 全局独立监管非阻断提醒（主控可见全分支，统一决策防互踩）---'
      : '--- 独立监管非阻断提醒（异步随本轮附带，涉及方向或策略调整须以主控 lead 裁决为准）---';
    parts.push(
      header + '\n'
      + extra.open_warnings.slice(0, 6).map((w, i) => `${i + 1}. [${w.target_scope || 'workflow'}] [WARNING] ${w.title}${w.recommended_action ? ` → 建议：${w.recommended_action}` : ''}`).join('\n'),
    );
  }
  if (branch.role === 'master' && Array.isArray(extra.lead_sync_notes) && extra.lead_sync_notes.length) {
    parts.push(
      '--- 主控裁决转发子任务的最新执行回执同步（0 额外轮次）---\n'
      + extra.lead_sync_notes.slice(-4).map((n, i) => `${i + 1}. [${n.branch_key}${n.by_member_id ? ` @${n.by_member_id}` : ''}] 发现「${n.finding_title || n.finding_id}」已完成整改：${String(n.summary || '').slice(0, 180)}${n.evidence_ref ? `（证据：${n.evidence_ref}）` : ''}`).join('\n'),
    );
  }
  return parts.join('\n');
}

async function emitTuningEvent(cx, workflow, actorId, branchKey, kind, title, detail = {}) {
  const row = await one(
    `INSERT INTO tuning_events(workflow_id, branch_key, kind, actor_id, title, detail_json)
     VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
    [workflow.id, branchKey || null, kind, actorId || workflow.created_by, title, JSON.stringify(detail)],
    cx,
  );
  // Also insert into native AgentMesh events so /api/v1/events SSE immediately wakes connected web clients!
  await cx.query(
    `INSERT INTO events(task_id, member_id, kind, refs, source) VALUES($1,$2,$3,$4,'web')`,
    [workflow.task_id, actorId || workflow.created_by, 'tuning_' + kind, JSON.stringify({ workflow_id: workflow.id, branch_key: branchKey, tuning_event_id: row.id })],
  );
  return row;
}

async function enqueueDispatch(cx, workflow, taskNumber, branch, action, extra = {}) {
  // Mark older pending dispatches for this branch as superseded so the runner never executes stale epochs.
  await cx.query(
    `UPDATE tuning_dispatches SET status='superseded', updated_at=now()
     WHERE workflow_id=$1 AND branch_key=$2 AND status='pending' AND epoch < $3`,
    [workflow.id, branch.branch_key, branch.epoch],
  );
  const suffix = extra.dedupe_suffix ? ':' + extra.dedupe_suffix : '';
  const dedupeKey = `${workflow.id}:${branch.branch_key}:e${branch.epoch}:${action}${suffix}`;
  const targetAgentId = branch.target_agent_id || workflow.target_agent_id || 'managed-default';
  const targetAgentKind = branch.target_agent_kind || workflow.target_agent_kind || 'managed';
  const harness = branch.harness || 'dsh';
  const skills = Array.isArray(branch.skills_json) && branch.skills_json.length ? branch.skills_json : [branch.skill_ref];
  const amWs = resolveAmTaskWorkspace({
    baseProjectPath: branch.project_path,
    role: branch.role,
    track: branch.track,
    skills,
    taskNumber,
    workflowTitle: workflow.title,
  });
  const sessionProjectPath = branch.runtime_context_json?.session_project_path || amWs.session_project_path;
  const taskSubdir = branch.runtime_context_json?.task_subdir || amWs.task_subdir;
  let enrichedExtra = { ...extra, session_project_path: sessionProjectPath };
  if (!extra.open_warnings && !['pause_branch', 'cancel_trial', 'stop_workflow'].includes(action)) {
    const alreadyDelivered = new Set(
      Array.isArray(branch.runtime_context_json?.delivered_warning_ids)
        ? branch.runtime_context_json.delivered_warning_ids.map(String)
        : [],
    );
    const warnRowsRaw = branch.role === 'master'
      ? await many(
          `SELECT id, target_scope, severity, title, recommended_action FROM tuning_oversight_findings
           WHERE workflow_id=$1 AND objective_version=$2 AND severity IN ('warning', 'advice') AND status='open'
           ORDER BY CASE severity WHEN 'warning' THEN 0 ELSE 1 END, created_at DESC LIMIT 12`,
          [workflow.id, Number(workflow.objective_version || 1)],
          cx,
        )
      : await many(
          `SELECT id, target_scope, severity, title, recommended_action FROM tuning_oversight_findings
           WHERE workflow_id=$1 AND objective_version=$2 AND severity='warning' AND status='open'
             AND (target_scope='workflow' OR target_scope=$3)
           ORDER BY created_at DESC LIMIT 6`,
          [workflow.id, Number(workflow.objective_version || 1), branch.branch_key],
          cx,
        );
    const warnRows = warnRowsRaw.filter(w => !alreadyDelivered.has(String(w.id))).slice(0, branch.role === 'master' ? 6 : 3);
    if (warnRows.length) {
      enrichedExtra = { ...enrichedExtra, open_warnings: warnRows };
    }
  }
  if (
    branch.role === 'master'
    && !['pause_branch', 'cancel_trial', 'stop_workflow'].includes(action)
    && Array.isArray(branch.runtime_context_json?.lead_sync_notes)
    && branch.runtime_context_json.lead_sync_notes.length
  ) {
    enrichedExtra = { ...enrichedExtra, lead_sync_notes: branch.runtime_context_json.lead_sync_notes.slice(-4) };
  }
  // AR12: Automatically carry pending orchestration rules delta to any branch that has not yet applied the latest stored rules version!
  if (
    !['pause_branch', 'cancel_trial', 'stop_workflow'].includes(action)
    && !enrichedExtra.oversight_mode
    && !enrichedExtra.non_interrupting_rule_update
  ) {
    const wfRulesCur = resolveWorkflowRules(workflow, taskNumber);
    const appliedRulesVer = Number(branch.runtime_context_json?.rules_version_applied || 0);
    if (wfRulesCur.version > 1 && wfRulesCur.version > appliedRulesVer) {
      enrichedExtra = {
        ...enrichedExtra,
        pending_rules_update: {
          version: wfRulesCur.version,
          storage_root: wfRulesCur.storage_root,
          rules: wfRulesCur.rules,
        },
      };
    }
  }
  const siblingBranches = await many(
    `SELECT branch_key, parent_branch_key, title, role, track, harness, status, assignee_member_id, delegation_status, delegation_json, target_agent_name, skills_json, skill_ref, allow_split, max_splits, scope_contract, termination_criteria, backup_delegates_json
     FROM tuning_branches WHERE workflow_id=$1 ORDER BY branch_key`,
    [workflow.id],
    cx,
  );
  const payload = {
    overlay_only: (branch.agents_preset_mode || 'overlay') === 'overlay',
    origin_tag: 'agentmesh',
    target_agent_id: targetAgentId,
    target_agent_kind: targetAgentKind,
    target_agent_owner_id: branch.target_agent_owner_id || null,
    assignee_member_id: branch.assignee_member_id || null,
    codexweb_grant_id: branch.codexweb_grant_id || null,
    delegated_a2a: Boolean(branch.assignee_member_id && branch.delegation_status === 'accepted' && branch.codexweb_grant_id),
    codexweb_origin: workflow.codexweb_origin || process.env.HUB_CODEXWEB_URL || (hasBuiltinDevCodexWeb ? 'https://172.16.111.100:18788' : ''),
    forbidden_mutations: FORBIDDEN_MUTATIONS,
    workflow_id: workflow.id,
    task_id: workflow.task_id,
    task_number: taskNumber == null ? null : Number(taskNumber),
    workflow_title: workflow.title,
    model_name: workflow.model_name,
    framework_name: workflow.framework_name,
    objective_version: workflow.objective_version,
    objective: workflow.objective_json,
    current_best: workflow.current_best_json,
    guardrail_config: workflow.guardrail_config,
    guardrail_state: workflow.guardrail_state,
    candidate_resources: workflow.candidate_resources_json || [],
    branch_key: branch.branch_key,
    branch_title: branch.title,
    role: branch.role,
    track: branch.track,
    harness,
    llm_provider: branch.llm_provider || '',
    llm_model: branch.llm_model || '',
    reasoning_effort: branch.reasoning_effort || '',
    project_path: branch.project_path,
    session_project_path: sessionProjectPath,
    task_subdir: taskSubdir,
    am_category_project: amWs.is_am_managed ? amWs.project_path : null,
    skill_ref: skills[0] || branch.skill_ref,
    skills,
    agents_preset_mode: branch.agents_preset_mode || 'overlay',
    agents_preset_text: branch.agents_preset_text || '',
    design_ready: branch.design_ready,
    dies: branch.dies_json || [],
    epoch: branch.epoch,
    session_id: branch.session_id || null,
    action,
    brief: buildOverlayBrief(workflow, taskNumber, branch, enrichedExtra, siblingBranches),
    extra: enrichedExtra,
    agentmesh_url: `${(process.env.HUB_WEB_URL || (hasBuiltinDevCodexWeb ? 'http://172.16.111.100:18898' : '')).replace(/\/+$/, '')}/tuning/${workflow.id}`,
  };
  const existing = await one('SELECT * FROM tuning_dispatches WHERE dedupe_key=$1', [dedupeKey], cx);
  if (existing) return existing;
  return one(
    `INSERT INTO tuning_dispatches(workflow_id, branch_key, epoch, objective_version, action, dedupe_key, target_agent_id, harness, payload_json)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [workflow.id, branch.branch_key, branch.epoch, Number(workflow.objective_version || 1), action, dedupeKey, targetAgentId, harness, JSON.stringify(payload)],
    cx,
  );
}

const DEFAULT_OVERSIGHT_SKILLS = [
  'agent-led-inference-tuner',
  'inference-reproduction',
  'inference-request-trace',
  'inference-kb',
];

const OVERSIGHT_FOCUS_LABELS = {
  plan_critique: '目标与计划合理性批判',
  efficiency_correction: '低效/钻牛角尖识别与纠偏',
  evidence_audit: '阶段成果真实性与严谨性核查',
  adversarial_test: '边界条件与稳定性对抗测试',
  verification_recheck: '整改结果自主复核闭环',
};

function extractStructuredBlock(rawText, tag) {
  const text = String(rawText || '');
  if (!text) return null;
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('```\\s*' + escaped + '\\s*\\n([\\s\\S]*?)```', 'gi');
  let lastMatch = null;
  let m;
  while ((m = re.exec(text)) !== null) {
    lastMatch = m[1];
  }
  if (!lastMatch) return null;
  try {
    const parsed = JSON.parse(lastMatch.trim());
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // Attempt forgiving trim between first '{' and last '}'
    const s = lastMatch.indexOf('{');
    const e = lastMatch.lastIndexOf('}');
    if (s >= 0 && e > s) {
      try {
        const parsed = JSON.parse(lastMatch.slice(s, e + 1));
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function collectAllowedEvidenceRefs(expList = [], co = {}, openFindings = []) {
  const refs = new Set();
  const addRef = (v) => {
    const s = String(v || '').trim();
    if (s && s.length >= 2 && s !== '无') refs.add(s);
  };
  for (const e of (expList || [])) addRef(e?.evidence_ref);
  if (co && typeof co === 'object') {
    const pkg = co.repro_package || {};
    addRef(pkg.manifest_ref);
    addRef(pkg.repro_script_ref);
    addRef(pkg.patch_ref);
    addRef(pkg.report_ref);
    addRef(pkg.package_ref);
    addRef(pkg.image_ref);
    addRef(co.independent_repro?.evidence_ref);
    const coRuns = Array.isArray(co.stability_check?.runs)
      ? co.stability_check.runs
      : (Array.isArray(co.stability_check?.rounds) ? co.stability_check.rounds : []);
    for (const r of coRuns) {
      addRef(r?.evidence_ref);
      addRef(r?.log_ref);
    }
  }
  for (const f of (openFindings || [])) addRef(f?.evidence_ref);
  return [...refs].slice(0, 24);
}

function buildOversightReviewPrompt({
  workflow,
  ov,
  focus = 'adversarial_test',
  targetScope = 'workflow',
  brList = [],
  expList = [],
  openFindings = [],
  customNote = '',
  triggerKind = 'manual',
  reverifyFinding = null,
  bootstrapPrompt = '',
  includeVerdictProtocol = true,
  sessionProjectPath = '',
  allowedEvidenceRefs = null,
}) {
  const focusTitle = OVERSIGHT_FOCUS_LABELS[focus] || focus;
  const obj = workflow.objective_json || {};
  const co = workflow.closeout_json && typeof workflow.closeout_json === 'object' ? workflow.closeout_json : {};
  const coRuns = Array.isArray(co.stability_check?.runs)
    ? co.stability_check.runs
    : (Array.isArray(co.stability_check?.rounds) ? co.stability_check.rounds : []);
  const coVerdict = co.stability_check?.computed?.stable_verdict || '—';
  const coConclusion = String(co.stability_check?.conclusion || '').trim();
  const ovNote = String(ov?.note || '').trim();
  const objCustomNotes = String(obj.custom_notes || '').trim();
  const objGoalPrompt = String(obj.goal_prompt || '').trim();
  const hasNumericThresholds = obj.ttft_ms != null || obj.tpot_ms != null || obj.throughput_tps != null;
  const allowedRefs = Array.isArray(allowedEvidenceRefs) ? allowedEvidenceRefs : collectAllowedEvidenceRefs(expList, co, openFindings);
  const ovProjDisplay = ov.project_path || AM_PROJECT_CATEGORIES.oversight.path;
  const splitShards = brList.filter(x => x.parent_branch_key);
  const lines = [
    bootstrapPrompt || '',
    `【独立监管与 A2A 对抗审查 · TASK-${workflow.task_number} · 目标 v${workflow.objective_version} · 重点：${focusTitle}${triggerKind !== 'manual' ? ` · 自动事件触发(${triggerKind})` : ''}】`,
    `你是独立同事 (@${ov.overseer_member_id}) 授权派驻的监管 Agent，监管范围：${targetScope === 'workflow' ? '整体工作流' : `子任务 ${targetScope}`}，大类 Project：${ovProjDisplay}${sessionProjectPath && sessionProjectPath !== ovProjDisplay ? `（任务会话子目录：${sessionProjectPath}）` : ''}。`,
    `路由纪律（先主控裁决防互踩）：所有阻断级与紧急纠偏一律先投递给主控协调节点 lead 统一裁决，由 lead 决定直接举证回复或转发对应子任务（含委派同事分支）整改，禁止绕过主控直接改写子任务方向。请在 findings[].target_scope 准确写明受影响分支。`,
    objGoalPrompt
      ? `【自然语言任务目标与完整验收口径 (v${workflow.objective_version})】：\n${objGoalPrompt.slice(0, 4500)}${objGoalPrompt.length > 4500 ? '\n...(已截断，完整目标已登记在工作流 v' + workflow.objective_version + ')' : ''}`
      : '',
    hasNumericThresholds
      ? `附加量化性能阈值 (v${workflow.objective_version})：TTFT ≤ ${obj.ttft_ms ?? '—'}ms / TPOT ≤ ${obj.tpot_ms ?? '—'}ms / TPS ≥ ${obj.throughput_tps ?? '—'} / 精度：${obj.accuracy_gate || 'Golden无回退'}`
      : `验收门禁说明 (v${workflow.objective_version})：${obj.accuracy_gate || '按自然语言任务目标与实测交付证据核验'}（注意：若上方自然语言目标已给出具体矩阵/数值指标，应直接以自然语言目标中的量化标准为准，不得误判为缺少阈值）`,
    objCustomNotes ? `目标附加约束（必须纳入核验口径）：${objCustomNotes}` : '',
    ovNote ? `监管附加说明（接入范围与重点）：${ovNote}` : '',
    `分支实况：${brList.map(x => `${x.branch_key}${x.parent_branch_key ? `(分裂自 ${x.parent_branch_key})` : ''}[${x.status}${x.assignee_member_id ? `, 受托=@${x.assignee_member_id}` : ''}, tok=${x.tokens_used}, 无进展=${x.no_progress_rounds}轮${x.scope_contract ? `, 范围=${String(x.scope_contract).slice(0, 60)}` : ''}${x.termination_criteria ? `, 终止=${String(x.termination_criteria).slice(0, 50)}` : ''}]: ${(x.last_summary || '').slice(0, 95)}`).join(' | ')}`,
    splitShards.length
      ? `并行分裂分工专项核查（共 ${splitShards.length} 个分裂子任务）：请重点核查各分裂子任务的 scope_contract 是否真正正交无重复劳动、是否避免抢同一台卡、是否具备清晰终止条件，以及主控是否违规抢活。`
      : '',
    `当期实验(${expList.length}条)：${expList.map(e => `${e.branch_key}/${e.run_label}(TTFT=${e.ttft_ms},TPOT=${e.tpot_ms},TPS=${e.throughput_tps},acc=${e.accuracy_ok},ref=${e.evidence_ref || '无'})`).join(' ; ') || '暂无实测'}`,
    co.status
      ? `交付收尾状态：status=${co.status}, rev=${co.revision || 0}, 包摘要=${co.repro_package?.package_digest || '无'}, 复测轮数=${coRuns.length}, 稳态判定=${coVerdict}${coConclusion ? `, 稳态结论=${coConclusion.slice(0, 240)}` : ''}`
      : '',
    openFindings.length
      ? `本监管未闭环发现(${openFindings.length}条)：${openFindings.map(f => `[id=${f.id} | ${f.severity} | ${f.status} | 交锋=${f.debate_rounds || 0}轮] ${f.title}${f.lead_response ? `｜主控/执行方回应：${f.lead_response.slice(0, 120)}` : ''}`).join(' ; ')}`
      : '',
    reverifyFinding
      ? `【待复核整改发现 id=${reverifyFinding.id}】原问题：[${reverifyFinding.severity}] ${reverifyFinding.title}（${reverifyFinding.critique.slice(0, 220)}）；主控/执行方最新整改回应：${reverifyFinding.lead_response || '（已提交新实测证据）'}。请严格核查证据与回应是否实质闭环：若已充分闭环请给出 resolve；若仍存漏洞请给出 reopen_challenge 与具体质疑。`
      : '',
    customNote ? `专项审查指令：${customNote}` : '',
    `【绝对任务隔离围栏（H-4 硬约束·严禁越界）】本次审查严格限定在当前任务 TASK-${workflow.task_number}（目标 v${workflow.objective_version}）。严禁调用 read / glob / grep / bash 读取、列举或搜索任何其他历史任务目录、其他 TASK-<编号>、兄弟任务或工作区无关目录。当前任务允许核验的白名单证据引用：[${allowedRefs.length ? allowedRefs.join(' ; ') : '无外部原件，请直接基于上方结构化上下文作答，禁止调用读文件工具'}]。任何跨任务读取都将被执行器实时拦截并记为审查违规！`,
    includeVerdictProtocol
      ? `执行纪律（高效省 Token）：优先直接依据上方工作流实况、实验指标与白名单 evidence_ref 原件开展精准批判与对抗核查，严禁无目的地遍历仓库目录；严禁在零实验或缺乏客观漏洞证据时臆造 blocker。`
      : `请直接依据上方已提供的上下文给出简明批判与纠偏结论（直接回答，无需调用工具遍历目录文件）。`,
  ];
  if (includeVerdictProtocol) {
    lines.push(
      '',
      '【先轻审后深查 · 省 Token 分层纪律】首轮优先直接核对上方目标差距、实验变化量与白名单 evidence_ref 索引给出结论；仅在指标矛盾、精度异常或复现核验确有必要时再按需读取白名单内单一原件，严禁扫目录遍历无关历史任务。',
      '【A2A 结构化自主判定协议（必须附在回复末尾，系统将自动先路由给主控 lead 裁决防互踩，或自动复核闭环）】',
      '```am-oversight-verdict',
      JSON.stringify({
        verdict: reverifyFinding ? 'verified_close | reopen_challenge' : 'pass | critique | block',
        summary: '一句核心审查结论',
        findings: reverifyFinding
          ? [{ action: 'resolve', finding_id: reverifyFinding.id, resolution_note: '若整改充分则填闭环理由；若不通过则把 action 改为留空数组并将 verdict 设为 reopen_challenge' }]
          : [{ action: 'open', target_scope: targetScope, category: focus === 'verification_recheck' ? 'evidence_audit' : focus, severity: 'blocker | warning | advice', title: '仅发现明确问题时填写，无问题则 findings 置空数组 []', critique: '具体证据与批判依据', recommended_action: '明确纠偏/补测动作', evidence_ref: '证据路径或实验名' }],
        a2a_challenge: {
          target_branch: 'lead',
          affected_branch: targetScope,
          urgent: false,
          message: '仅 blocker 或确需立即提交主控裁决的纠偏才填写质疑与期望证据；系统强制先交 lead 裁决防互踩；普通 warning/advice 请省略本字段',
        },
      }),
      '```',
    );
  }
  return lines.filter(Boolean).join('\n');
}

const TRIGGER_PRIORITY = {
  objective_changed: 100,
  verification_recheck: 90,
  closeout_completed: 80,
  milestone_accuracy_fail: 75,
  milestone_goal_met: 70,
  no_progress_guardrail: 60,
  branch_split: 55,
  overseer_joined_existing_work: 50,
  lead_plan_ready: 40,
  milestone_new_best: 20,
};

async function enqueueOversightReviewTx(cx, workflow, ov, grant, {
  actorId = 'system',
  focus = 'adversarial_test',
  targetScope = null,
  customNote = '',
  requestId = '',
  triggerKind = 'manual',
  triggerKey = '',
  autoTriggered = false,
  autoApplyVerdict = true,
  autoDispatchChallenge = false,
  reverifyFinding = null,
  bootstrapPrompt = '',
  includeVerdictProtocol = true,
  triggerReasons = [],
  closeoutMeta = null,
} = {}) {
  const effectiveScope = String(targetScope || ov.scope || 'workflow').trim() || 'workflow';
  const brList = await many(
    'SELECT branch_key, parent_branch_key, title, role, track, harness, status, assignee_member_id, tokens_used, no_progress_rounds, allow_split, max_splits, scope_contract, termination_criteria, last_summary FROM tuning_branches WHERE workflow_id=$1 ORDER BY branch_key',
    [workflow.id],
    cx,
  );
  const expList = await many(
    'SELECT branch_key, run_label, ttft_ms, tpot_ms, throughput_tps, accuracy_ok, evidence_ref, stale_for_objective FROM tuning_experiments WHERE workflow_id=$1 AND objective_version=$2 ORDER BY created_at DESC LIMIT 10',
    [workflow.id, workflow.objective_version],
    cx,
  );
  const openFindings = await many(
    `SELECT id, severity, status, title, critique, lead_response, debate_rounds, target_scope, evidence_ref
     FROM tuning_oversight_findings
     WHERE workflow_id=$1 AND overseer_id=$2 AND objective_version=$3 AND status IN ('open','acknowledged')
     ORDER BY created_at DESC LIMIT 8`,
    [workflow.id, ov.id, workflow.objective_version],
    cx,
  );
  const prevState0 = ov.auto_state_json && typeof ov.auto_state_json === 'object' ? ov.auto_state_json : {};
  const ovSkills = Array.isArray(ov.skills_json) && ov.skills_json.length ? ov.skills_json.map(String) : DEFAULT_OVERSIGHT_SKILLS;
  const ovWs = resolveAmTaskWorkspace({
    baseProjectPath: ov.project_path || AM_PROJECT_CATEGORIES.oversight.path,
    kind: 'oversight',
    skills: ovSkills,
    taskNumber: workflow.task_number,
    workflowTitle: workflow.title,
  });
  const ovProjectPath = ovWs.project_path;
  const ovSessionProjectPath = prevState0.session_project_path || ovWs.session_project_path;
  const ovTaskSubdir = prevState0.task_subdir || ovWs.task_subdir;
  const handoffSwitchNote = prevState0.pending_handoff_note ? String(prevState0.pending_handoff_note) : '';
  const digestNote = Array.isArray(prevState0.pending_digest) && prevState0.pending_digest.length
    ? `期间合并记录的常规进展摘要：${prevState0.pending_digest.slice(-5).join('；')}`
    : '';
  const mergedCustomNote = [handoffSwitchNote, customNote, digestNote].filter(Boolean).join('\n');
  const effectiveBootstrapPrompt = bootstrapPrompt
    || (prevState0.bootstrap?.fallback_needed && !prevState0.bootstrap?.prompt_delivered
      ? String(prevState0.bootstrap.agent_bootstrap_prompt || '')
      : '');
  const coObj = workflow.closeout_json && typeof workflow.closeout_json === 'object' ? workflow.closeout_json : {};
  const allowedEvidenceRefs = collectAllowedEvidenceRefs(expList, coObj, openFindings);
  const oversightPrompt = buildOversightReviewPrompt({
    workflow,
    ov,
    focus,
    targetScope: effectiveScope,
    brList,
    expList,
    openFindings,
    customNote: mergedCustomNote,
    triggerKind,
    reverifyFinding,
    bootstrapPrompt: effectiveBootstrapPrompt,
    includeVerdictProtocol,
    sessionProjectPath: ovSessionProjectPath,
    allowedEvidenceRefs,
  });

  const ovBranchKey = `oversight:${ov.id.slice(0, 12)}`;
  // A05: NEVER truncate raw correlation keys to 48 chars (UUID alone is 36 chars)! Always hash full key cleanly!
  const rawDedupeMaterial = String(
    requestId
    || triggerKey
    || `${triggerKind}:${reverifyFinding?.id || ''}:${randomUUID()}`,
  );
  const keyHash = createHash('sha256').update(rawDedupeMaterial).digest('hex').slice(0, 20);
  const dedupeKey = `${workflow.id}:${ovBranchKey}:v${workflow.objective_version}:${focus}:${keyHash}`;
  const existing = await one('SELECT * FROM tuning_dispatches WHERE dedupe_key=$1', [dedupeKey], cx);
  if (existing) return existing;

  const focusTitle = OVERSIGHT_FOCUS_LABELS[focus] || focus;
  const siblingBranches = await many(
    `SELECT branch_key, parent_branch_key, title, role, track, harness, status, assignee_member_id, delegation_status, delegation_json, target_agent_name, skills_json, skill_ref, allow_split, max_splits, scope_contract, termination_criteria, backup_delegates_json
     FROM tuning_branches WHERE workflow_id=$1 ORDER BY branch_key`,
    [workflow.id],
    cx,
  );
  const payload = {
    overlay_only: true,
    origin_tag: 'agentmesh',
    target_agent_id: grant.agent_id,
    target_agent_kind: grant.agent_kind,
    target_agent_owner_id: grant.grantor_member_id,
    codexweb_grant_id: grant.id,
    codexweb_origin: workflow.codexweb_origin || process.env.HUB_CODEXWEB_URL || (hasBuiltinDevCodexWeb ? 'https://172.16.111.100:18788' : ''),
    workflow_id: workflow.id,
    task_id: workflow.task_id,
    task_number: workflow.task_number,
    workflow_title: workflow.title,
    model_name: workflow.model_name,
    framework_name: workflow.framework_name,
    objective_version: workflow.objective_version,
    branch_key: ovBranchKey,
    branch_title: `独立监管(${focusTitle}) · @${ov.overseer_member_id}`,
    role: 'overseer',
    track: 'oversight',
    harness: ov.harness || 'dsh',
    llm_provider: String(prevState0.llm_provider || ''),
    llm_model: String(prevState0.llm_model || ''),
    reasoning_effort: String(prevState0.reasoning_effort || ''),
    project_path: ovProjectPath,
    session_project_path: ovSessionProjectPath,
    task_subdir: ovTaskSubdir,
    am_category_project: ovWs.is_am_managed ? ovWs.project_path : null,
    skill_ref: ovSkills[0] || 'agent-led-inference-tuner',
    skills: ovSkills,
    epoch: 1,
    session_id: ov.session_id || null,
    action: 'dsh_turn',
    brief: oversightPrompt,
    extra: {
      oversight_mode: true,
      overseer_id: ov.id,
      overseer_member_id: ov.overseer_member_id,
      focus,
      target_scope: effectiveScope,
      trigger_kind: triggerKind,
      trigger_key: triggerKey || rawDedupeMaterial,
      trigger_reasons: Array.isArray(triggerReasons) && triggerReasons.length ? triggerReasons : [triggerKind],
      auto_triggered: Boolean(autoTriggered),
      auto_apply_verdict: autoApplyVerdict !== false,
      auto_dispatch_challenge: Boolean(autoDispatchChallenge),
      reverify_finding_id: reverifyFinding ? reverifyFinding.id : null,
      task_isolation_enforced: true,
      allowed_evidence_refs: allowedEvidenceRefs,
      ...(closeoutMeta && typeof closeoutMeta === 'object' ? {
        closeout_review_token: closeoutMeta.review_token || null,
        closeout_revision: Number(closeoutMeta.closeout_revision || 0) || null,
        candidate_experiment_id: closeoutMeta.candidate_experiment_id || null,
        package_digest: closeoutMeta.package_digest || '',
      } : {}),
      dsh_prompt: oversightPrompt,
      prompt: oversightPrompt,
      run_label: `独立监管 · ${focusTitle}`,
    },
    agentmesh_url: `${(process.env.HUB_WEB_URL || (hasBuiltinDevCodexWeb ? 'http://172.16.111.100:18898' : '')).replace(/\/+$/, '')}/tuning/${workflow.id}`,
  };
  const disp = await one(
    `INSERT INTO tuning_dispatches(workflow_id, branch_key, epoch, objective_version, action, dedupe_key, target_agent_id, harness, payload_json)
     VALUES($1,$2,1,$3,'dsh_turn',$4,$5,$6,$7) RETURNING *`,
    [workflow.id, ovBranchKey, Number(workflow.objective_version || 1), dedupeKey, grant.agent_id, ov.harness || 'dsh', JSON.stringify(payload)],
    cx,
  );

  // Update auto_state_json tracking (seen triggers, cooldown timestamp, clear drained digest & delivered switch handoff, bootstrap mark)
  const prevState = { ...prevState0 };
  if (prevState.pending_handoff_note) {
    delete prevState.pending_handoff_note;
  }
  if (autoTriggered) {
    const prevSeen = Array.isArray(prevState.seen_triggers) ? prevState.seen_triggers : [];
    const nextSeen = triggerKey ? [...new Set([...prevSeen, triggerKey])].slice(-60) : prevSeen;
    prevState.last_auto_trigger_at = new Date().toISOString();
    prevState.last_trigger_kind = triggerKind;
    prevState.seen_triggers = nextSeen;
    prevState.auto_triggers_count = Number(prevState.auto_triggers_count || 0) + 1;
    prevState.pending_digest = [];
  }
  if (effectiveBootstrapPrompt && prevState.bootstrap) {
    prevState.bootstrap = { ...prevState.bootstrap, prompt_delivered: true };
  }
  await cx.query(`UPDATE tuning_overseers SET auto_state_json=$2, updated_at=now() WHERE id=$1`, [ov.id, JSON.stringify(prevState)]);

  await emitTuningEvent(
    cx,
    workflow,
    actorId,
    effectiveScope === 'workflow' ? null : effectiveScope,
    autoTriggered ? 'oversight_auto_triggered' : 'oversight_review_triggered',
    `${autoTriggered ? '🤖 事件自动唤起' : '⚡ 已唤起'}同事 @${ov.overseer_member_id} 的独立监管 Agent「${ov.agent_name}」开展「${focusTitle}」${triggerKind !== 'manual' ? `（触发源：${triggerKind}）` : ''}`,
    {
      overseer_id: ov.id,
      dispatch_id: disp.id,
      focus,
      target_scope: effectiveScope,
      harness: ov.harness,
      project_path: ovProjectPath,
      trigger_kind: triggerKind,
      trigger_reasons: payload.extra.trigger_reasons,
      auto_triggered: Boolean(autoTriggered),
      reverify_finding_id: reverifyFinding?.id || null,
    },
  );
  return disp;
}

/**
 * Event-driven Autonomous A2A Oversight Trigger (with A06 pending-queue & Token-saving inflection policy!):
 * - When an overseer is busy with an in-flight review, high-priority triggers (accuracy_fail, closeout_completed,
 *   objective_changed, verification_recheck, milestone_goal_met, no_progress_guardrail) are QUEUED into
 *   `auto_state_json.pending_triggers` and automatically drained when the current review finishes (NEVER dropped!).
 * - Routine incremental `milestone_new_best` under default `key_inflections` policy is batched into `pending_digest`
 *   to save tokens unless `trigger_policy === 'every_best'`.
 */
async function maybeTriggerAutoOversightTx(cx, workflow, actorId, {
  focus = 'evidence_audit',
  triggerKind = 'milestone_audit',
  triggerKey = '',
  branchKey = null,
  onlyOverseerId = null,
  reverifyFinding = null,
  customNote = '',
  bypassCooldown = false,
  triggerReasons = [],
  closeoutMeta = null,
} = {}) {
  const emptyPushes = [];
  emptyPushes.dispatched = [];
  emptyPushes.queued = [];
  if (!workflow || workflow.status !== 'running') return emptyPushes;
  const activeOverseers = await many(
    `SELECT o.*, g.id AS g_id, g.grantor_member_id AS g_grantor, g.agent_id AS g_agent_id,
            g.agent_name AS g_agent_name, g.agent_kind AS g_agent_kind, g.auth_mode AS g_auth_mode, g.status AS g_status
     FROM tuning_overseers o
     JOIN tuning_codexweb_grants g ON g.id = o.codexweb_grant_id AND g.status = 'active'
     WHERE o.workflow_id = $1 AND o.status = 'active' AND o.auto_mode = true
     ORDER BY o.created_at ASC`,
    [workflow.id],
    cx,
  );
  if (!activeOverseers.length) return emptyPushes;

  const pushes = [];
  pushes.dispatched = [];
  pushes.queued = [];
  const nowMs = Date.now();
  const isReverify = triggerKind === 'verification_recheck' && Boolean(reverifyFinding);
  const isHighPriority = Boolean(
    isReverify
    || ['objective_changed', 'closeout_completed', 'milestone_accuracy_fail', 'milestone_goal_met', 'no_progress_guardrail'].includes(triggerKind),
  );

  for (const ov of activeOverseers) {
    if (onlyOverseerId && String(ov.id) !== String(onlyOverseerId)) continue;
    if (!isReverify && branchKey && ov.scope !== 'workflow' && ov.scope !== branchKey) continue;
    const focusList = Array.isArray(ov.focus_areas_json) && ov.focus_areas_json.length
      ? ov.focus_areas_json.map(String)
      : ['plan_critique', 'efficiency_correction', 'evidence_audit', 'adversarial_test'];
    if (!isReverify && focus !== 'verification_recheck' && !focusList.includes(focus)) continue;

    const st = ov.auto_state_json && typeof ov.auto_state_json === 'object' ? { ...ov.auto_state_json } : {};
    const seen = Array.isArray(st.seen_triggers) ? st.seen_triggers : [];
    if (triggerKey && seen.includes(triggerKey)) continue;

    // Strategy 1 (Token Economy): Under default `key_inflections` policy, routine incremental `milestone_new_best`
    // is folded into `pending_digest` instead of spawning an extra LLM call on every small tweak!
    const triggerPolicy = String(st.trigger_policy || 'key_inflections');
    if (triggerKind === 'milestone_new_best' && triggerPolicy !== 'every_best') {
      const nextDigest = [...(Array.isArray(st.pending_digest) ? st.pending_digest : []), customNote || triggerKey].slice(-8);
      st.pending_digest = nextDigest;
      await cx.query(`UPDATE tuning_overseers SET auto_state_json=$2, updated_at=now() WHERE id=$1`, [ov.id, JSON.stringify(st)]);
      continue;
    }

    // Check if an oversight dispatch is already pending or claimed for this overseer
    const ovBranchKey = `oversight:${ov.id.slice(0, 12)}`;
    const busyOv = await one(
      `SELECT id, objective_version FROM tuning_dispatches WHERE workflow_id=$1 AND branch_key=$2 AND status IN ('pending','claimed') LIMIT 1`,
      [workflow.id, ovBranchKey],
      cx,
    );
    if (busyOv) {
      // A06 & H-2: NEVER drop high-priority triggers while busy! Persist in pending_triggers queue WITH closeout_meta and record in pushes.queued!
      if (isHighPriority) {
        const curQueue = Array.isArray(st.pending_triggers) ? [...st.pending_triggers] : [];
        const dedupeSlot = isReverify
          ? `reverify:${reverifyFinding.id}`
          : (triggerKind === 'objective_changed' ? `obj:v${workflow.objective_version}` : `${triggerKind}:${branchKey || 'workflow'}:${workflow.objective_version}`);
        const nextEntry = {
          slot: dedupeSlot,
          priority: TRIGGER_PRIORITY[triggerKind] || 50,
          focus: isReverify ? 'verification_recheck' : focus,
          triggerKind,
          triggerKey: triggerKey || `${triggerKind}:${Date.now()}`,
          branchKey: reverifyFinding?.target_scope || branchKey || ov.scope || 'workflow',
          reverify_finding_id: reverifyFinding?.id || null,
          customNote: String(customNote || '').slice(0, 600),
          triggerReasons: Array.isArray(triggerReasons) && triggerReasons.length ? triggerReasons : [triggerKind],
          objective_version: Number(workflow.objective_version || 1),
          closeout_meta: closeoutMeta && typeof closeoutMeta === 'object' ? closeoutMeta : null,
          queued_at: new Date().toISOString(),
        };
        const filtered = curQueue.filter(q => q && q.slot !== dedupeSlot);
        filtered.push(nextEntry);
        filtered.sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0));
        st.pending_triggers = filtered.slice(0, 12);
        await cx.query(`UPDATE tuning_overseers SET auto_state_json=$2, updated_at=now() WHERE id=$1`, [ov.id, JSON.stringify(st)]);
        pushes.queued.push({
          overseer_id: ov.id,
          overseer_member_id: ov.overseer_member_id,
          slot: dedupeSlot,
          busy_dispatch_id: busyOv.id,
        });
      }
      continue;
    }

    // For routine non-critical triggers, avoid burning tokens while THIS overseer has an unanswered 'open' blocker;
    // STILL allow objective_changed, verification_recheck, and closeout_completed!
    if (!isReverify && !['objective_changed', 'closeout_completed', 'milestone_accuracy_fail'].includes(triggerKind)) {
      const openUnansweredBlk = await one(
        `SELECT id FROM tuning_oversight_findings
         WHERE workflow_id=$1 AND overseer_id=$2 AND objective_version=$3 AND severity='blocker' AND status='open'
         LIMIT 1`,
        [workflow.id, ov.id, workflow.objective_version],
        cx,
      );
      if (openUnansweredBlk) continue;
    }

    const cooldownSec = Math.max(0, Number(st.auto_cooldown_sec ?? 20));
    const lastTriggerMs = st.last_auto_trigger_at ? Date.parse(st.last_auto_trigger_at) : 0;
    if (!bypassCooldown && !isReverify && !['objective_changed', 'closeout_completed', 'milestone_accuracy_fail'].includes(triggerKind) && cooldownSec > 0 && lastTriggerMs > 0 && (nowMs - lastTriggerMs) < cooldownSec * 1000) {
      continue;
    }

    const grant = {
      id: ov.g_id,
      workflow_id: workflow.id,
      grantor_member_id: ov.g_grantor,
      agent_id: ov.g_agent_id,
      agent_name: ov.g_agent_name,
      agent_kind: ov.g_agent_kind,
      auth_mode: ov.g_auth_mode,
      status: ov.g_status,
    };
    const disp = await enqueueOversightReviewTx(cx, workflow, ov, grant, {
      actorId,
      focus: isReverify ? 'verification_recheck' : focus,
      targetScope: reverifyFinding?.target_scope || branchKey || ov.scope || 'workflow',
      customNote,
      triggerKind,
      triggerKey: triggerKey || `${triggerKind}:${Date.now()}`,
      triggerReasons: Array.isArray(triggerReasons) && triggerReasons.length ? triggerReasons : [triggerKind],
      autoTriggered: true,
      autoApplyVerdict: true,
      autoDispatchChallenge: true,
      reverifyFinding,
      includeVerdictProtocol: true,
      closeoutMeta,
    });
    if (disp) {
      pushes.push({ grant, dispatch: disp });
      pushes.dispatched.push({
        overseer_id: ov.id,
        overseer_member_id: ov.overseer_member_id,
        dispatch_id: disp.id,
      });
    }
  }
  return pushes;
}

/**
 * A06: Drain the next queued high-priority oversight trigger for an overseer right after its in-flight review completes!
 */
async function drainQueuedOversightTriggerTx(cx, workflow, ov, actorId) {
  if (!workflow || workflow.status !== 'running' || !ov || ov.status !== 'active' || ov.auto_mode !== true) return null;
  const st = ov.auto_state_json && typeof ov.auto_state_json === 'object' ? { ...ov.auto_state_json } : {};
  const queue = Array.isArray(st.pending_triggers) ? [...st.pending_triggers] : [];
  if (!queue.length) return null;
  // Filter out stale triggers belonging to older objective versions!
  const valid = queue
    .filter(q => q && Number(q.objective_version || workflow.objective_version) === Number(workflow.objective_version))
    .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0));
  if (!valid.length) {
    st.pending_triggers = [];
    await cx.query(`UPDATE tuning_overseers SET auto_state_json=$2, updated_at=now() WHERE id=$1`, [ov.id, JSON.stringify(st)]);
    return null;
  }
  const ovBranchKey = `oversight:${ov.id.slice(0, 12)}`;
  const stillBusy = await one(
    `SELECT id FROM tuning_dispatches WHERE workflow_id=$1 AND branch_key=$2 AND status IN ('pending','claimed') LIMIT 1`,
    [workflow.id, ovBranchKey],
    cx,
  );
  if (stillBusy) return null;

  const grant = ov.codexweb_grant_id
    ? await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [ov.codexweb_grant_id], cx)
    : null;
  if (!grant) return null;

  // Pop highest-priority valid trigger (skipping reverify triggers whose finding is already closed!)
  let chosen = null;
  let reverifyFinding = null;
  const remaining = [];
  for (const item of valid) {
    if (chosen) {
      remaining.push(item);
      continue;
    }
    if (item.reverify_finding_id) {
      const fRow = await one(`SELECT * FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2`, [item.reverify_finding_id, workflow.id], cx);
      if (!fRow || !['open', 'acknowledged'].includes(fRow.status)) continue;
      reverifyFinding = fRow;
    }
    chosen = item;
  }
  st.pending_triggers = remaining;
  const ovFresh = await one(
    `UPDATE tuning_overseers SET auto_state_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
    [ov.id, JSON.stringify(st)],
    cx,
  );
  if (!chosen) return null;

  const disp = await enqueueOversightReviewTx(cx, workflow, ovFresh, grant, {
    actorId,
    focus: chosen.focus || 'evidence_audit',
    targetScope: chosen.branchKey || ovFresh.scope || 'workflow',
    customNote: chosen.customNote || '',
    triggerKind: chosen.triggerKind || 'queued_trigger',
    triggerKey: chosen.triggerKey || `queued:${chosen.slot}:${Date.now()}`,
    triggerReasons: chosen.triggerReasons || [chosen.triggerKind],
    autoTriggered: true,
    autoApplyVerdict: true,
    autoDispatchChallenge: true,
    reverifyFinding,
    includeVerdictProtocol: true,
    closeoutMeta: chosen.closeout_meta || null,
  });
  if (disp && chosen.triggerKind === 'closeout_completed') {
    await updateCloseoutOversightReviewTx(cx, workflow.id, ovFresh.id, (prev) => ({
      ...(prev || {}),
      overseer_id: ovFresh.id,
      overseer_member_id: ovFresh.overseer_member_id,
      status: 'in_flight',
      dispatch_id: disp.id,
      drained_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }), {
      expectedObjectiveVersion: Number(workflow.objective_version || 1),
      expectedReviewToken: chosen.closeout_meta?.review_token || null,
      expectedCloseoutRevision: chosen.closeout_meta?.closeout_revision || null,
    });
  }
  return disp ? { grant, dispatch: disp } : null;
}

const MEASUREMENT_SCOPE_META = {
  formal_accept: { label: '正式验收口径', formal: true },
  full_batch: { label: '全程含首波', formal: true },
  end_to_end: { label: '端到端全链路', formal: true },
  warm_steady: { label: '预热后稳态', formal: true },
  cold_baseline: { label: '冷启基线', formal: true },
  exploratory: { label: '快速探索/单算子', formal: false },
};

const CLOSEOUT_PASSING_VERDICTS = new Set(['pass', 'approve', 'approved', 'ok', 'verified_close', 'critique']);
const CLOSEOUT_BLOCKING_VERDICTS = new Set(['block', 'blocked', 'reject', 'rejected', 'reopen_challenge']);

async function updateCloseoutOversightReviewTx(cx, workflowId, overseerId, updater, {
  expectedObjectiveVersion = null,
  expectedReviewToken = null,
  expectedCloseoutRevision = null,
} = {}) {
  const wfRow = await one(`SELECT id, objective_version, closeout_json FROM tuning_workflows WHERE id=$1 FOR UPDATE`, [workflowId], cx);
  if (!wfRow) return null;
  const co = wfRow.closeout_json && typeof wfRow.closeout_json === 'object' ? { ...wfRow.closeout_json } : null;
  if (!co || co.status !== 'completed') return null;
  const ovRev = co.oversight_review && typeof co.oversight_review === 'object' ? { ...co.oversight_review } : null;
  if (!ovRev || !ovRev.reviews || typeof ovRev.reviews !== 'object') return null;
  if (expectedObjectiveVersion != null && Number(ovRev.objective_version || 0) !== Number(expectedObjectiveVersion)) return null;
  if (expectedReviewToken && ovRev.review_token && String(ovRev.review_token) !== String(expectedReviewToken)) return null;
  if (expectedCloseoutRevision != null && Number(ovRev.closeout_revision || 0) !== Number(expectedCloseoutRevision)) return null;
  const prevRec = ovRev.reviews[String(overseerId)] || null;
  const nextRec = updater(prevRec, ovRev, co);
  if (!nextRec) return null;
  const nextReviews = { ...ovRev.reviews, [String(overseerId)]: nextRec };
  const nextCo = {
    ...co,
    oversight_review: {
      ...ovRev,
      reviews: nextReviews,
      updated_at: new Date().toISOString(),
    },
  };
  await cx.query(`UPDATE tuning_workflows SET closeout_json=$2, updated_at=now() WHERE id=$1`, [workflowId, JSON.stringify(nextCo)]);
  return nextCo.oversight_review;
}

async function reconcileCloseoutBlockedReviewTx(cx, workflowId, overseerId, objectiveVersion) {
  const wfRow = await one(`SELECT id, objective_version, closeout_json FROM tuning_workflows WHERE id=$1 FOR UPDATE`, [workflowId], cx);
  if (!wfRow) return;
  const co = wfRow.closeout_json && typeof wfRow.closeout_json === 'object' ? wfRow.closeout_json : null;
  const ovRev = co?.oversight_review;
  const rec = ovRev?.reviews?.[String(overseerId)];
  if (!co || co.status !== 'completed' || !rec || rec.status !== 'blocked') return;
  if (Number(ovRev.objective_version || 0) !== Number(objectiveVersion || wfRow.objective_version)) return;
  const blkIds = Array.isArray(rec.blocker_finding_ids) ? rec.blocker_finding_ids.filter(Boolean) : [];
  if (!blkIds.length) return;
  const stillOpen = await one(
    `SELECT count(*)::int AS cnt FROM tuning_oversight_findings
     WHERE workflow_id=$1 AND id = ANY($2::text[]) AND status IN ('open','acknowledged')`,
    [workflowId, blkIds],
    cx,
  );
  if (Number(stillOpen?.cnt || 0) === 0) {
    await updateCloseoutOversightReviewTx(cx, workflowId, overseerId, (prev) => ({
      ...(prev || {}),
      status: 'passed',
      reason: 'blockers_verified_resolved',
      resolved_after_blocker: true,
      updated_at: new Date().toISOString(),
    }), { expectedObjectiveVersion: Number(ovRev.objective_version) });
  }
}

async function resumeCloseoutReviewsTx(cx, workflow, actorId) {
  const co = workflow.closeout_json;
  const review = co?.oversight_review;
  const pushes = [];
  if (co?.status !== 'completed' || !review?.reviews
      || Number(review.objective_version) !== Number(workflow.objective_version)
      || Number(review.closeout_revision) !== Number(co.revision)) return pushes;
  const rows = await many(
    `SELECT * FROM tuning_overseers WHERE workflow_id=$1 AND status='active' AND auto_mode=true FOR UPDATE`,
    [workflow.id], cx,
  );
  for (const ov of rows) {
    const rec = review.reviews[ov.id];
    if (!['queued', 'in_flight', 'pending'].includes(rec?.status)) continue;
    const busy = await one(
      `SELECT id FROM tuning_dispatches WHERE workflow_id=$1 AND branch_key=$2
         AND status IN ('pending','claimed') LIMIT 1`,
      [workflow.id, `oversight:${ov.id.slice(0, 12)}`], cx,
    );
    if (busy) continue;
    const state = { ...(ov.auto_state_json || {}) };
    const queue = Array.isArray(state.pending_triggers) ? state.pending_triggers : [];
    const previous = queue.find(q => q?.triggerKind === 'closeout_completed'
      && q.closeout_meta?.review_token === review.review_token);
    // A superseded dispatch is immutable. Give the recovery a distinct idempotency key per resume.
    const { review_token, closeout_revision, objective_version, candidate_experiment_id, package_digest } = review;
    state.pending_triggers = queue.filter(q => q && q.triggerKind !== 'closeout_completed');
    state.pending_triggers.push({
      slot: previous?.slot || `closeout_completed:resume:${objective_version}`,
      triggerKind: 'closeout_completed', focus: 'evidence_audit', priority: TRIGGER_PRIORITY.closeout_completed,
      triggerKey: `restore:${review_token}:${workflow.epoch}`,
      objective_version, branchKey: previous?.branchKey || ov.scope || 'workflow',
      customNote: previous?.customNote || `恢复第 ${closeout_revision} 版交付收尾复核，请核对复现包及稳态数据`,
      closeout_meta: { review_token, closeout_revision, objective_version, candidate_experiment_id, package_digest },
    });
    const item = await drainQueuedOversightTriggerTx(cx, workflow, { ...ov, auto_state_json: state }, actorId);
    if (item) {
      pushes.push(item);
    } else {
      await updateCloseoutOversightReviewTx(cx, workflow.id, ov.id, prev => ({
        ...prev, status: 'manual_required', reason: 'resume_unavailable', updated_at: new Date().toISOString(),
      }), { expectedReviewToken: review_token, expectedCloseoutRevision: closeout_revision });
    }
  }
  return pushes;
}

function resolvedCloseoutReview(rec) {
  if (rec?.status === 'passed') return true;
  if (rec?.status !== 'manual_override' || !rec.override_by || rec.override_by !== rec.overseer_member_id) return false;
  const reason = String(rec.override_reason || '').trim();
  return reason.length >= 6 && reason !== 'overseer_switched_to_manual_mode'
    && reason !== `监管同事 @${rec.overseer_member_id} 已人工核查复现包与稳态数据，确认放行当前收尾`;
}

// A new revision needs new evidence. Manual mode stops automatic work, never the review obligation.
// An outgoing reviewer may disconnect immediately. An equivalent new reviewer can take their place
// when the next revision is submitted. One active reviewer covers at most one prior assignment.
async function carryReviewAssignments(cx, workflowId, previous, entries, now) {
  if (!previous?.reviews) return;
  const rows = await many(
    'SELECT id, overseer_member_id, scope, status FROM tuning_overseers WHERE workflow_id=$1',
    [workflowId], cx,
  );
  const byId = new Map(rows.map(o => [String(o.id), o]));
  const prior = Object.entries(previous.reviews);
  const reserved = new Set(prior.map(([id]) => id));
  for (const [id, old] of prior) {
    if (entries[id]) continue;
    const owner = byId.get(id);
    const scope = owner?.scope || old?.scope || 'workflow';
    const successor = owner?.status === 'active' ? owner : rows.find(o =>
      o.status === 'active' && !reserved.has(String(o.id)) && (o.scope === scope || o.scope === 'workflow'));
    const nextId = String(successor?.id || id);
    reserved.add(nextId);
    entries[nextId] = {
      ...(entries[nextId] || {
        status: successor ? 'manual_required' : 'reviewer_withdrawn',
        overseer_id: nextId,
        overseer_member_id: successor?.overseer_member_id || old?.overseer_member_id,
        updated_at: now,
      }),
      ...(id !== nextId ? { replaces_overseer_id: id } : {}),
      scope: successor?.scope || scope,
    };
  }
}

async function assertOverseerNotHoldingPendingCloseoutTx(cx, wfCur, ovId, actionLabel = '此操作') {
  const objVer = Number(wfCur.objective_version || 1);
  const co = wfCur.closeout_json && typeof wfCur.closeout_json === 'object' ? wfCur.closeout_json : null;
  const rec = co?.status === 'completed'
    && Number(co?.oversight_review?.objective_version || 0) === objVer
    && Number(co?.oversight_review?.closeout_revision || 0) === Number(co.revision || 0)
    ? co.oversight_review?.reviews?.[String(ovId)]
    : null;
  if (rec && !resolvedCloseoutReview(rec)) {
    ensure(
      false,
      'OVERSIGHT_CLOSEOUT_REVIEW_REQUIRED',
      `该监管同事在当前目标 v${objVer} 下尚有未通过的交付收尾监管审查（状态：${rec.status}），主控禁止通过${actionLabel}绕过收尾审查；请待监管复核通过或由监管同事本人处理`,
      409,
      { overseer_id: ovId, closeout_review_status: rec.status },
    );
  }
}

/**
 * H-1 / H-2 / H-3 Unified Closeout Oversight Gate (Single Source of Truth):
 * Shared by complete_closeout(auto_submit_delivery), submit_delivery, and delivery_review(decision='accepted').
 * - H-1: Checks authoritative `tuning_dispatches.objective_version` column for v1/v2/vN!
 * - H-2: Checks active auto-overseers' `auto_state_json.pending_triggers` for queued `closeout_completed`!
 * - H-3: Checks persisted `closeout_json.oversight_review.reviews` so failed / verdict_missing / verdict_invalid / scope_violation / blocked NEVER slip through!
 */
async function assertCloseoutOversightClearedTx(cx, wfCur, actionLabel = '提交验收') {
  const workflowId = wfCur.id;
  const objVer = Number(wfCur.objective_version || 1);

  const pendingCloseoutOv = await many(
    `SELECT id,
            payload_json->'extra'->>'overseer_id' AS overseer_id,
            payload_json->'extra'->>'overseer_member_id' AS overseer_member_id,
            status,
            objective_version
     FROM tuning_dispatches
     WHERE workflow_id=$1
       AND COALESCE(objective_version, (payload_json->>'objective_version')::int, 1) = $2
       AND status IN ('pending','claimed')
       AND COALESCE((payload_json->'extra'->>'oversight_mode')::boolean, false) = true
       AND (payload_json->'extra'->>'trigger_kind') = 'closeout_completed'`,
    [workflowId, objVer],
    cx,
  );

  const activeOverseers = await many(
    `SELECT id, overseer_member_id, auto_mode, scope, focus_areas_json, auto_state_json
     FROM tuning_overseers
     WHERE workflow_id=$1 AND status='active'`,
    [workflowId],
    cx,
  );
  const activeAllMap = new Map(activeOverseers.map(o => [String(o.id), o]));

  const queuedCloseoutOv = [];
  for (const ov of activeOverseers) {
    if (ov.auto_mode !== true) continue;
    const pt = Array.isArray(ov.auto_state_json?.pending_triggers) ? ov.auto_state_json.pending_triggers : [];
    const hit = pt.find(q => q && q.triggerKind === 'closeout_completed' && Number(q.objective_version || objVer) === objVer);
    if (hit) {
      queuedCloseoutOv.push({
        overseer_id: ov.id,
        overseer_member_id: ov.overseer_member_id,
        status: 'queued',
        slot: hit.slot || null,
        queued_at: hit.queued_at || null,
      });
    }
  }

  const co = wfCur.closeout_json && typeof wfCur.closeout_json === 'object' ? wfCur.closeout_json : {};
  const coOv = co.oversight_review && typeof co.oversight_review === 'object' ? co.oversight_review : null;
  const pendingFromState = [];
  const invalidFromState = [];
  if (
    co.status === 'completed'
    && coOv
    && Number(coOv.objective_version || 0) === objVer
    && Number(coOv.closeout_revision || 0) === Number(co.revision || 0)
    && coOv.reviews && typeof coOv.reviews === 'object'
  ) {
    for (const [ovId, rec] of Object.entries(coOv.reviews)) {
      if (resolvedCloseoutReview(rec)) continue;
      const ovRow = activeAllMap.get(String(ovId));
      const entry = {
        overseer_id: ovId,
        overseer_member_id: rec?.overseer_member_id || ovRow?.overseer_member_id,
        status: ovRow ? (rec?.status || 'manual_required') : 'reviewer_withdrawn',
        reason: rec?.reason || (ovRow ? 'review_required' : 'reviewer_withdrawn'),
        dispatch_id: rec?.dispatch_id || null,
      };
      if (ovRow?.auto_mode && ['in_flight', 'queued', 'pending'].includes(entry.status)
          && [...pendingCloseoutOv, ...queuedCloseoutOv].some(r => String(r.overseer_id) === String(ovId))) {
        pendingFromState.push(entry);
      } else {
        invalidFromState.push(entry);
      }
    }
  }

  const pendingCombined = [];
  const seenPend = new Set();
  for (const item of [...pendingCloseoutOv, ...queuedCloseoutOv, ...pendingFromState]) {
    const k = String(item.overseer_id || item.id || '');
    if (k && seenPend.has(k)) continue;
    if (k) seenPend.add(k);
    pendingCombined.push(item);
  }
  ensure(
    pendingCombined.length === 0,
    'OVERSIGHT_REVIEW_PENDING',
    `当前目标 v${objVer} 尚有 ${pendingCombined.length} 项在途或排队中的交付收尾监管审查（@${pendingCombined.map(r => r.overseer_member_id).filter(Boolean).join(', ') || 'overseer'}），请等待监管复核完成后再${actionLabel}`,
    409,
    {
      pending_oversight_reviews: pendingCombined,
      queued_oversight_reviews: queuedCloseoutOv,
    },
  );
  ensure(
    invalidFromState.length === 0,
    'OVERSIGHT_CLOSEOUT_REVIEW_INVALID',
    `当前目标 v${objVer} 的交付收尾监管审查未产生有效通过判定（${invalidFromState.map(r => `@${r.overseer_member_id}: ${r.status}${r.reason && r.reason !== r.status ? `(${r.reason})` : ''}`).join('；')}），禁止在缺乏有效监管判定时${actionLabel}；请重新触发复核或由监管人明确人工复核。原监管已退出时，请先接入同范围监管，再重新提交收尾`,
    409,
    { invalid_oversight_reviews: invalidFromState },
  );
}

/**
 * A01: Whenever an oversight blocker is opened (manually OR autonomously) while a workflow is in
 * `waiting_review`, atomically bounce the workflow back to `running` (`delivery_closeout`) and
 * mark the pending submission as `blocked_by_oversight` so it can NEVER be signed off with open blockers!
 */
async function bounceWaitingReviewOnBlockerTx(cx, workflow, actorId, finding) {
  if (!workflow || workflow.status !== 'waiting_review' || !finding || finding.severity !== 'blocker') {
    return workflow;
  }
  const nowIso = new Date().toISOString();
  const prevRev = workflow.delivery_review_json && typeof workflow.delivery_review_json === 'object'
    ? workflow.delivery_review_json
    : {};
  const nextRev = {
    ...prevRev,
    status: 'blocked_by_oversight',
    blocked_by_finding_id: finding.id,
    blocked_by_overseer: finding.overseer_member_id || actorId,
    blocked_at: nowIso,
    blocked_reason: `独立监管阻断「${finding.title}」拦截待审送审单，已退回整改并需关闭阻断后重新送审`,
  };
  const nextWf = await one(
    `UPDATE tuning_workflows
     SET status='running', stage='delivery_closeout', delivery_review_json=$2, updated_at=now()
     WHERE id=$1 RETURNING *`,
    [workflow.id, JSON.stringify(nextRev)],
    cx,
  );
  await cx.query(`UPDATE tasks SET status='in_progress', version=version+1, updated_at=now() WHERE id=$1`, [workflow.task_id]);
  await emitTuningEvent(cx, nextWf, actorId, finding.target_scope === 'workflow' ? 'lead' : finding.target_scope, 'delivery_blocked_by_oversight',
    `独立监管阻断「${finding.title}」已拦截待审送审单 #${String(prevRev.submission_id || '').slice(0, 8)}，工作流已自动退回整改（需整改并由监管复核关闭阻断后重新送审）`,
    { finding_id: finding.id, previous_submission_id: prevRev.submission_id || null, overseer_member_id: finding.overseer_member_id || actorId });
  if (workflow.created_by && workflow.created_by !== actorId) {
    await notify(cx, workflow.task_id, workflow.created_by, 'tuning_delivery_blocked', `tuning:del_blk:${finding.id}`, {
      workflow_id: workflow.id,
      task_number: workflow.task_number,
      finding_id: finding.id,
      by_member_id: actorId,
      message: `TASK-${workflow.task_number} 待审送审单已被独立监管阻断「${finding.title}」拦截退回，请整改并由监管复核关闭后重新送审`,
      url: `/tuning/${workflow.id}?tab=oversight`,
    });
  }
  return { ...nextWf, task_number: workflow.task_number };
}

/**
 * A07: Cross-instance direct push helper — NEVER prematurely marks a turn-requiring dispatch as terminal 'acked'!
 * - If dispatch requires a model turn (`dsh_turn` or `handoff_resume` with `auto_resume !== false`):
 *   record session binding & `lifecycle_stage='turn_dispatched'` on `result_json` while keeping dispatch `claimed`
 *   so the genuine model execution receipt is processed (NEVER discarded as duplicate!).
 * - Only non-turn bind dispatches (`spawn_session` / `bind_only`) are immediately acked.
 */
async function drainA2ADispatchPushes(actor, pushList) {
  if (!Array.isArray(pushList) || !pushList.length) return [];
  const results = [];
  for (const item of pushList) {
    if (!item?.grant || !item?.dispatch) continue;
    const d = item.dispatch;
    const p = d.payload_json || {};
    const requiresModelTurn = d.action === 'dsh_turn'
      || (d.action === 'handoff_resume' && p.extra?.auto_resume !== false);
    const pushed = await pushAuthorizedCodexWebDispatch(item.grant, p)
      .catch(err => ({ pushed: false, mode: 'outbound_runner', lifecycle_stage: 'push_error', error: err instanceof Error ? err.message : String(err) }));
    if (pushed.pushed && pushed.session_id) {
      if (requiresModelTurn || pushed.requires_model_receipt) {
        // A07: Record session_bound / turn_dispatched WITHOUT terminating dispatch as 'acked'!
        await db.query(
          `UPDATE tuning_dispatches
           SET status=CASE WHEN status='pending' THEN 'claimed' ELSE status END,
               claimed_by=COALESCE(claimed_by, $2),
               result_json=COALESCE(result_json, '{}'::jsonb) || $3::jsonb,
               updated_at=now()
           WHERE id=$1 AND status IN ('pending','claimed')`,
          [
            d.id,
            `direct_push:${item.grant.agent_id}`,
            JSON.stringify({
              lifecycle_stage: pushed.lifecycle_stage || 'turn_dispatched',
              session_id: pushed.session_id,
              session_url: pushed.session_url || null,
              delivery_mode: pushed.mode,
              turn_started: Boolean(pushed.turn_started),
              bound_at: new Date().toISOString(),
            }),
          ],
        ).catch(() => {});
        if (p.extra?.oversight_mode && p.extra?.overseer_id) {
          await db.query(
            `UPDATE tuning_overseers SET session_id=COALESCE($2, session_id), session_url=COALESCE($3, session_url), updated_at=now() WHERE id=$1`,
            [p.extra.overseer_id, pushed.session_id, pushed.session_url || null],
          ).catch(() => {});
        } else {
          await db.query(
            `UPDATE tuning_branches SET session_id=COALESCE($3, session_id), session_url=COALESCE($4, session_url), updated_at=now() WHERE workflow_id=$1 AND branch_key=$2`,
            [d.workflow_id, d.branch_key, pushed.session_id, pushed.session_url || null],
          ).catch(() => {});
        }
      } else {
        await runnerAckDispatch(actor, d.id, {
          ok: true,
          ack_epoch: Number(d.epoch || 1),
          session_id: pushed.session_id,
          session_url: pushed.session_url,
          model_turn_executed: false,
          summary: `已通过同事授权的 CodexWeb (${item.grant.agent_name} · ${pushed.mode}) 绑定会话`,
        }).catch(() => {});
      }
    }
    results.push({
      dispatch_id: d.id,
      pushed: Boolean(pushed.pushed),
      mode: pushed.mode || 'outbound_runner',
      lifecycle_stage: pushed.lifecycle_stage || (pushed.pushed ? 'turn_dispatched' : 'queued_for_runner'),
      error: pushed.error || null,
    });
  }
  return results;
}

async function allocateLeases(cx, workflowId, branchKey, dies, ttlMinutes = 90) {
  if (!dies || !dies.length) return [];
  const leases = [];
  for (const d of dies) {
    const conflict = await one(
      `SELECT id, workflow_id, branch_key, state FROM tuning_leases
       WHERE server_id=$1 AND die_id=$2 AND state IN ('active','stopping','quarantined') FOR UPDATE`,
      [d.server, d.die],
      cx,
    );
    if (conflict) {
      if (conflict.workflow_id === workflowId && conflict.branch_key === branchKey && conflict.state === 'active') {
        const refreshed = await one(
          `UPDATE tuning_leases SET generation=generation+1, expires_at=now()+$2::int*interval '1 minute', updated_at=now()
           WHERE id=$1 RETURNING *`,
          [conflict.id, ttlMinutes],
          cx,
        );
        leases.push(refreshed);
        continue;
      }
      ensure(
        false,
        'DIE_CONFLICT',
        `卡位 ${d.server}:Die${d.die} 已被占用 (状态=${conflict.state}, 分支=${conflict.branch_key})，禁止重复分配`,
        409,
        { server: d.server, die: d.die, holder_branch: conflict.branch_key, holder_state: conflict.state },
      );
    }
    const inserted = await one(
      `INSERT INTO tuning_leases(workflow_id, branch_key, server_id, die_id, state, expires_at)
       VALUES($1,$2,$3,$4,'active',now()+$5::int*interval '1 minute') RETURNING *`,
      [workflowId, branchKey, d.server, d.die, ttlMinutes],
      cx,
    );
    leases.push(inserted);
  }
  return leases;
}

async function releaseBranchLeases(cx, workflowId, branchKey, { includeQuarantined = false, includeStopping = false } = {}) {
  const states = ['active'];
  if (includeQuarantined) states.push('quarantined', 'stopping');
  else if (includeStopping) states.push('stopping');
  const rows = await many(
    `UPDATE tuning_leases SET state='released', updated_at=now()
     WHERE workflow_id=$1 AND branch_key=$2 AND state = ANY($3::text[]) RETURNING *`,
    [workflowId, branchKey, states],
    cx,
  );
  return rows;
}

function isWorkflowAdminOrSystem(actor) {
  if (!actor) return false;
  if (actor.source === 'worker' || actor.source === 'runner' || actor.role === 'service') return true;
  return actor.role === 'owner' || actor.role === 'admin';
}

export function resolveWorkflowPermission(actor, workflow, branches = [], overseers = []) {
  const actorId = String(actor?.id || '');
  const isAdmin = isWorkflowAdminOrSystem(actor);
  const isCreator = Boolean(actorId && workflow?.created_by && String(workflow.created_by) === actorId);
  const isViewer = actor?.role === 'viewer';
  const canManage = !isViewer && (isAdmin || isCreator);

  const ownedBranchKeys = [];
  const pendingDelegateBranchKeys = [];
  const backupPoolBranchKeys = [];
  for (const b of branches || []) {
    if (!b || !b.branch_key) continue;
    const isMaster = b.role === 'master' || b.branch_key === 'lead';
    if (!isMaster) {
      if (b.delegation_status === 'pending_acceptance' && String(b.delegation_json?.to_member_id || '') === actorId) {
        pendingDelegateBranchKeys.push(b.branch_key);
      } else if (actorId && String(b.assignee_member_id || '') === actorId && b.delegation_status !== 'pending_acceptance') {
        ownedBranchKeys.push(b.branch_key);
      }
      const backups = Array.isArray(b.backup_delegates_json) ? b.backup_delegates_json : [];
      if (actorId && backups.some(x => String(x?.member_id || '') === actorId && ['pending_acceptance', 'accepted'].includes(String(x?.status || '')))) {
        backupPoolBranchKeys.push(b.branch_key);
      }
    }
  }

  const activeOverseerIds = [];
  const pendingOverseerIds = [];
  for (const ov of overseers || []) {
    if (!ov || !ov.id) continue;
    if (actorId && String(ov.overseer_member_id || '') === actorId) {
      if (ov.status === 'active') activeOverseerIds.push(String(ov.id));
      else if (ov.status === 'pending_acceptance') pendingOverseerIds.push(String(ov.id));
    }
  }
  const overseerIds = [...activeOverseerIds, ...pendingOverseerIds];
  const isAssignee = ownedBranchKeys.length > 0 || pendingDelegateBranchKeys.length > 0 || backupPoolBranchKeys.length > 0;
  const isOverseer = overseerIds.length > 0;
  const canView = isAdmin || isCreator || isAssignee || isOverseer;
  const effectiveEditableBranches = canManage
    ? (branches || []).map(b => b.branch_key).filter(Boolean)
    : (isViewer ? [] : ownedBranchKeys);

  let accessRole = 'none';
  if (canManage) accessRole = 'full';
  else if (isAdmin || isCreator) accessRole = 'viewer';
  else if (isAssignee && isOverseer) accessRole = 'assignee_overseer';
  else if (isAssignee) accessRole = 'assignee';
  else if (isOverseer) accessRole = 'overseer';

  return {
    access_role: accessRole,
    can_view: canView,
    can_manage_workflow: canManage,
    can_delete_workflow: canManage,
    can_pause_resume_workflow: canManage,
    can_edit_objective_pool: canManage,
    can_edit_lead_rules: canManage,
    can_add_branch: canManage,
    can_manage_overseers: canManage,
    can_interact_oversight: !isViewer && (canManage || isOverseer),
    can_submit_oversight_message: !isViewer && activeOverseerIds.length > 0,
    can_accept_overseer_invite: !isViewer && pendingOverseerIds.length > 0,
    editable_branch_keys: effectiveEditableBranches,
    owned_branch_keys: isViewer ? [] : ownedBranchKeys,
    pending_delegate_branch_keys: isViewer ? [] : pendingDelegateBranchKeys,
    backup_pool_branch_keys: isViewer ? [] : backupPoolBranchKeys,
    overseer_ids: overseerIds,
    active_overseer_ids: isViewer ? [] : activeOverseerIds,
    pending_overseer_ids: isViewer ? [] : pendingOverseerIds,
  };
}

async function listVisibleWorkflowIdsForActor(cx, actor) {
  if (!actor || isWorkflowAdminOrSystem(actor)) return null;
  const aid = String(actor.id || '');
  const rows = await many(
    `SELECT DISTINCT w.id
     FROM tuning_workflows w
     LEFT JOIN tuning_branches b ON b.workflow_id = w.id
     LEFT JOIN tuning_overseers o ON o.workflow_id = w.id AND o.status IN ('pending_acceptance','active')
     WHERE w.created_by = $1
        OR (b.role <> 'master' AND b.branch_key <> 'lead' AND (
              (b.assignee_member_id = $1 AND COALESCE(b.delegation_status, 'none') <> 'pending_acceptance')
              OR (b.delegation_status = 'pending_acceptance' AND b.delegation_json->>'to_member_id' = $1)
              OR EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(b.backup_delegates_json, '[]'::jsonb)) elem
                WHERE elem->>'member_id' = $1 AND elem->>'status' IN ('pending_acceptance','accepted')
              )
            ))
        OR o.overseer_member_id = $1`,
    [aid],
    cx,
  );
  return new Set(rows.map(r => String(r.id)));
}

function redactPoolForVisibleWorkflows(poolInfo, visibleWfIds) {
  if (!visibleWfIds) return poolInfo;
  const redactSlot = (s) => {
    if (!s?.workflow_id || visibleWfIds.has(String(s.workflow_id))) return s;
    return {
      ...s,
      workflow_id: null,
      task_number: null,
      workflow_title: '其他 A2A 任务占用',
      branch_key: null,
    };
  };
  return {
    ...poolInfo,
    die_pool: (poolInfo.die_pool || []).map(redactSlot),
    lease_history: (poolInfo.lease_history || []).filter(h => !h?.workflow_id || visibleWfIds.has(String(h.workflow_id))),
  };
}

async function assertControlActionPermissionTx(cx, actor, workflow, action, rawInput = {}) {
  const perms = workflow._permissions;
  if (!perms) return;
  if (perms.can_manage_workflow) return;

  const isPureOverseer = perms.access_role === 'overseer';
  const branchKey = String(rawInput?.branch_key || '').trim();
  const overseerId = String(rawInput?.overseer_id || '').trim();
  const ownsBranch = (bk) => Boolean(bk) && perms.editable_branch_keys.includes(bk);
  const hasPendingDelegate = (bk) => Boolean(bk) && perms.pending_delegate_branch_keys.includes(bk);
  const inBackupPool = (bk) => Boolean(bk) && perms.backup_pool_branch_keys.includes(bk);
  const ownsActiveOverseer = (oid) => Boolean(oid) && perms.active_overseer_ids.includes(oid);
  const ownsPendingOverseer = (oid) => Boolean(oid) && perms.pending_overseer_ids.includes(oid);
  const ownsAnyOverseer = (oid) => Boolean(oid) && perms.overseer_ids.includes(oid);

  // Global-only admin/lead actions — strictly forbidden for assignees and overseers
  const LEAD_ONLY_ACTIONS = new Set([
    'mark_design_ready',
    'cancel_trial',
    'partial_accept',
    'change_objective',
    'update_candidate_resources',
    'request_overall_report',
    'update_orchestration_rules',
    'waive_accept',
    'start_closeout',
    'update_closeout',
    'complete_closeout',
    'submit_delivery',
    'withdraw_delivery',
    'delivery_review',
    'add_branch',
    'delegate_branch',
    'invite_overseer',
    'attach_overseer',
    'lead_close_non_blocker_finding',
    'respond_oversight_finding',
    'arbitrate_oversight_finding',
    'split_branch',
    'terminate_branch',
  ]);
  if (LEAD_ONLY_ACTIONS.has(action)) {
    ensure(
      false,
      'FORBIDDEN',
      isPureOverseer
        ? '独立监管者仅可只读查看任务并在「独立监管与对抗」发送消息，禁止操作流程图节点或管理工作流'
        : '仅管理员或任务创建人 (Lead) 可执行该工作流级管理操作',
      403,
    );
  }

  // Pause & Resume: global pause/resume is strictly lead/admin; branch pause/resume is own-branch assignee only (NEVER overseer)
  if (action === 'force_pause' || action === 'resume') {
    if (!branchKey) {
      ensure(false, 'FORBIDDEN', isPureOverseer ? '独立监管者禁止暂停或恢复 A2A 协作任务' : '仅管理员或任务创建人 (Lead) 可执行全局暂停或恢复', 403);
    }
    ensure(
      ownsBranch(branchKey),
      'FORBIDDEN',
      isPureOverseer
        ? '独立监管者仅可只读查看，禁止暂停或恢复任何子任务分支'
        : `仅管理员、任务创建人或分支 ${branchKey} 的归属成员可暂停/恢复该子任务`,
      403,
    );
    return;
  }

  // Own-branch operational actions (strictly forbidden for overseers and non-owning assignees)
  const OWN_BRANCH_ACTIONS = new Set([
    'quarantine_branch',
    'reconcile_branch',
    'guardrail_ack',
    'dispatch_dsh',
    'release_branch_leases',
    'switch_resource',
    'handoff_harness',
    'update_branch_step',
    'report_external_job',
    'update_runtime_context',
    'revoke_branch_delegation',
  ]);
  if (OWN_BRANCH_ACTIONS.has(action)) {
    ensure(
      ownsBranch(branchKey),
      'FORBIDDEN',
      isPureOverseer
        ? '独立监管者仅可只读查看，禁止操作任何流程图子任务节点'
        : `您仅对归属自己的子任务拥有编辑与操作权限，无权操作分支 ${branchKey || '(未指定)'}`,
      403,
    );
    return;
  }

  if (action === 'update_branch_config') {
    ensure(
      ownsBranch(branchKey),
      'FORBIDDEN',
      isPureOverseer
        ? '独立监管者仅可只读查看，禁止修改任何子任务配置'
        : `您仅可编辑归属自己的子任务，无权修改分支 ${branchKey || '(未指定)'}`,
      403,
    );
    // Subtask assignees cannot alter lead orchestration controls (split policy / backup pool / reopen / withdraw_review)
    ensure(
      rawInput.allow_split === undefined
        && rawInput.max_splits === undefined
        && rawInput.backup_delegates === undefined
        && rawInput.reopen !== true
        && rawInput.withdraw_review !== true,
      'FORBIDDEN',
      '仅管理员或任务创建人 (Lead) 可修改子任务分裂策略、备选委派池或重新激活/撤回送审状态',
      403,
    );
    return;
  }

  if (action === 'sync_compute_env') {
    ensure(
      branchKey && ownsBranch(branchKey),
      'FORBIDDEN',
      isPureOverseer
        ? '独立监管者禁止同步算力凭据'
        : '仅管理员、任务创建人或该分支归属成员可同步此分支算力凭据',
      403,
    );
    return;
  }

  if (action === 'ask_branch') {
    const fromBranch = String(rawInput?.from_branch || '').trim();
    ensure(
      ownsBranch(fromBranch),
      'FORBIDDEN',
      isPureOverseer
        ? '独立监管者请使用「独立监管与对抗」模块发送监管消息，禁止发起跨分支执行问答'
        : `仅归属分支 ${fromBranch || '(未指定)'} 的成员可代表该分支发起跨分支提问`,
      403,
    );
    return;
  }

  if (action === 'answer_branch') {
    ensure(
      perms.editable_branch_keys.length > 0,
      'FORBIDDEN',
      '独立监管者仅可在「独立监管与对抗」模块发送消息，禁止回复流程图跨分支执行问答',
      403,
    );
    const waitRow = await one(`SELECT to_branch FROM tuning_waits WHERE id=$1 AND workflow_id=$2`, [String(rawInput?.wait_id || ''), workflow.id], cx);
    if (waitRow) {
      ensure(
        waitRow.to_branch !== 'human' && ownsBranch(waitRow.to_branch),
        'FORBIDDEN',
        waitRow.to_branch === 'human'
          ? '该阻塞已升级待任务负责人 (Lead) 或管理员人工确认裁决，当前成员无权代为答复'
          : `仅目标分支 ${waitRow.to_branch} 的归属成员或任务创建人可答复该等待事项`,
        403,
      );
    }
    return;
  }

  if (action === 'accept_branch_delegation' || action === 'decline_branch_delegation') {
    ensure(
      hasPendingDelegate(branchKey),
      'FORBIDDEN',
      `仅受邀接手分支 ${branchKey || '(未指定)'} 的同事本人可接受或拒绝该委派邀请`,
      403,
    );
    return;
  }

  if (action === 'accept_backup_delegate' || action === 'decline_backup_delegate') {
    ensure(
      inBackupPool(branchKey),
      'FORBIDDEN',
      `仅受邀加入分支 ${branchKey || '(未指定)'} 备选并行池的同事本人可响应邀请`,
      403,
    );
    return;
  }

  if (action === 'revoke_backup_delegate') {
    const targetMemberId = String(rawInput?.member_id || actor.id || '').trim();
    ensure(
      inBackupPool(branchKey) && targetMemberId === String(actor.id),
      'FORBIDDEN',
      '仅管理员、任务创建人或备选成员本人可退出备选并行池',
      403,
    );
    return;
  }

  // Independent Oversight module actions (strictly scoped to own overseer record)
  if (action === 'accept_overseer' || action === 'decline_overseer') {
    ensure(ownsPendingOverseer(overseerId), 'FORBIDDEN', '仅受邀监管同事本人可接受或拒绝该独立监管邀请', 403);
    return;
  }

  if (action === 'revoke_overseer') {
    ensure(ownsAnyOverseer(overseerId), 'FORBIDDEN', '仅监管同事本人、任务创建人或管理员可解绑该监管 Agent', 403);
    return;
  }

  if (action === 'submit_oversight_finding' || action === 'trigger_oversight_review' || action === 'configure_overseer' || action === 'switch_overseer_runtime' || action === 'override_closeout_oversight') {
    ensure(
      ownsActiveOverseer(overseerId),
      'FORBIDDEN',
      '仅已激活的独立监管同事本人可在「独立监管与对抗」模块执行该操作',
      403,
    );
    return;
  }

  if (action === 'resolve_oversight_finding') {
    ensure(
      perms.active_overseer_ids.length > 0,
      'FORBIDDEN',
      '仅提出该发现的独立监管同事本人可复核确认或驳回关闭',
      403,
    );
    const fRow = await one(`SELECT overseer_id FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2`, [String(rawInput?.finding_id || ''), workflow.id], cx);
    if (fRow) {
      ensure(
        ownsActiveOverseer(String(fRow.overseer_id || '')),
        'FORBIDDEN',
        '仅提出该发现的独立监管同事本人可复核关闭或驳回',
        403,
      );
    }
    return;
  }

  if (action === 'dual_control') {
    const sub = String(rawInput?.sub_action || '').trim();
    const isAcceptedAudit = ownsBranch('audit');
    ensure(
      isAcceptedAudit && (sub === 'relay_now' || (sub === 'nudge' && String(rawInput?.target || '') === 'audit')),
      'FORBIDDEN',
      '仅管理员、任务创建人（开发方）可执行该双核闭环控制；受邀审计同事可执行审计侧立即交接或向审计侧补充指令',
      403,
    );
    return;
  }

  if (action === 'sync_bootstrap') {
    if (overseerId) {
      ensure(ownsActiveOverseer(overseerId), 'FORBIDDEN', '仅该独立监管同事本人或管理员可同步监管端 Skill 环境', 403);
      return;
    }
    ensure(
      ownsBranch(branchKey),
      'FORBIDDEN',
      isPureOverseer ? '独立监管者禁止同步执行分支环境' : `仅分支 ${branchKey || '(未指定)'} 的归属成员或管理员可同步该分支环境`,
      403,
    );
    return;
  }

  // Fail-closed default for any unrecognized control action
  ensure(false, 'FORBIDDEN', '当前成员无权执行该 A2A 控制动作', 403);
}

async function requireWorkflowAccess(cx, actor, workflowId, { write = false, lock = false } = {}) {
  const row = await one(
    `SELECT w.*, t.number AS task_number, t.status AS task_status, t.owner_id AS task_owner_id,
            p.name AS project_name, a.rank
     FROM tuning_workflows w
     JOIN tasks t ON t.id = w.task_id
     JOIN projects p ON p.id = w.project_id
     JOIN (${projectRoles}) a ON a.project_id = w.project_id
     WHERE w.id = $2 AND ${visibleTask}
     ${lock ? 'FOR UPDATE OF w' : ''}`,
    [actor.id, workflowId],
    cx,
  );
  if (!row) throw hidden();
  const [brs, ovs] = await Promise.all([
    many(
      `SELECT branch_key, role, assignee_member_id, delegation_status, delegation_json, backup_delegates_json
       FROM tuning_branches WHERE workflow_id=$1`,
      [workflowId],
      cx,
    ),
    many(
      `SELECT id, overseer_member_id, status, scope
       FROM tuning_overseers WHERE workflow_id=$1 AND status IN ('pending_acceptance','active')`,
      [workflowId],
      cx,
    ),
  ]);
  const perms = resolveWorkflowPermission(actor, row, brs, ovs);
  ensure(perms.can_view, 'FORBIDDEN', '您未被邀请参与该 A2A 协作任务，无权查看或操作', 403);
  if (write) ensure(actor.role !== 'viewer' && row.rank >= 2, 'FORBIDDEN', '当前成员对该 A2A 协作任务无写权限', 403);
  row._permissions = perms;
  return row;
}

// A12 & Strategy 4: Single authoritative Token Ledger (execution + oversight + retry/superseded + unconfirmed + cache/net breakdown)!
function extractBreakdown(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const total = Number(obj.total || 0);
  const uncached = Number(obj.uncached_input || 0);
  const cached = Number(obj.cached_input || 0);
  const out = Number(obj.output || 0);
  if (!Number.isFinite(total) && !Number.isFinite(uncached) && !Number.isFinite(cached) && !Number.isFinite(out)) return null;
  if (total <= 0 && uncached <= 0 && cached <= 0 && out <= 0) return null;
  return {
    total: Math.max(0, Math.round(total || (uncached + cached + out))),
    uncached_input: Math.max(0, Math.round(uncached)),
    cached_input: Math.max(0, Math.round(cached)),
    output: Math.max(0, Math.round(out)),
    reasoning: Math.max(0, Math.round(Number(obj.reasoning || 0))),
    context_used: obj.context_used != null ? Math.max(0, Math.round(Number(obj.context_used))) : null,
    context_window: obj.context_window != null ? Math.max(0, Math.round(Number(obj.context_window))) : null,
    source: String(obj.source || ''),
  };
}

function summarizeCandidateResources(cands = []) {
  if (!Array.isArray(cands) || !cands.length) return '动态共享算力池（按需借用、完成释放）';
  const byChip = new Map();
  for (const c of cands) {
    const k = String(c?.chip || c?.node || '算力节点').trim() || '算力节点';
    byChip.set(k, (byChip.get(k) || 0) + 1);
  }
  const parts = [...byChip.entries()].map(([k, n]) => `${k} ×${n}`);
  return `候选算力池 ${cands.length} 台（${parts.join(' · ')}）`;
}

async function computeWorkflowTokenLedger(cx, workflowId) {
  const brRows = await many(
    `SELECT branch_key, harness, status, tokens_used, guardrail_review_pending, runtime_context_json
     FROM tuning_branches WHERE workflow_id=$1 ORDER BY branch_key`,
    [workflowId],
    cx,
  );
  const ovRows = await many(
    `SELECT id, overseer_member_id, harness, status, auto_state_json
     FROM tuning_overseers WHERE workflow_id=$1`,
    [workflowId],
    cx,
  );
  const dispAgg = await one(
    `SELECT COALESCE(SUM(CASE WHEN COALESCE((payload_json->'extra'->>'oversight_mode')::boolean, false)
                             THEN COALESCE((result_json->>'tokens_delta')::bigint, 0) ELSE 0 END), 0)::bigint AS oversight_tokens,
            COALESCE(SUM(CASE WHEN NOT COALESCE((payload_json->'extra'->>'oversight_mode')::boolean, false)
                               AND status IN ('superseded','failed')
                               AND COALESCE((result_json->>'branch_tokens_applied')::boolean, false) = false
                             THEN COALESCE((result_json->>'tokens_delta')::bigint, 0) ELSE 0 END), 0)::bigint AS exec_unapplied_retry_tokens,
            COALESCE(SUM(CASE WHEN status IN ('superseded','failed')
                             THEN COALESCE((result_json->>'tokens_delta')::bigint, 0) ELSE 0 END), 0)::bigint AS retry_superseded_tokens,
            COUNT(*) FILTER (WHERE COALESCE((result_json->>'usage_unconfirmed')::boolean, false))::int AS disp_unconfirmed
     FROM tuning_dispatches WHERE workflow_id=$1`,
    [workflowId],
    cx,
  );
  let branchTokens = 0;
  let pendingReviews = 0;
  const autoPaused = [];
  let branchUnconfirmed = 0;
  let uncachedSum = 0;
  let cachedSum = 0;
  let outputSum = 0;
  let hasBreakdown = false;
  const byBranch = [];
  for (const b of brRows) {
    const tok = Math.max(0, Number(b.tokens_used || 0));
    branchTokens += tok;
    if (b.guardrail_review_pending) pendingReviews += 1;
    if (b.status === 'paused_guardrail') autoPaused.push(b.branch_key);
    if (b.runtime_context_json?.usage_unconfirmed) branchUnconfirmed += 1;
    const bd = extractBreakdown(b.runtime_context_json?.token_breakdown);
    if (bd) {
      hasBreakdown = true;
      uncachedSum += bd.uncached_input;
      cachedSum += bd.cached_input;
      outputSum += bd.output;
    }
    byBranch.push({
      branch_key: b.branch_key,
      harness: b.harness || 'dsh',
      tokens: tok,
      ...(bd ? {
        uncached_input: bd.uncached_input,
        cached_input: bd.cached_input,
        output: bd.output,
        context_used: bd.context_used,
        context_window: bd.context_window,
        source: bd.source,
      } : {}),
    });
  }
  let overseerLiveSum = 0;
  for (const ov of ovRows) {
    const liveTok = Math.max(0, Number(ov.auto_state_json?.live_tokens_used || 0));
    overseerLiveSum += liveTok;
    const bd = extractBreakdown(ov.auto_state_json?.token_breakdown);
    if (bd) {
      hasBreakdown = true;
      uncachedSum += bd.uncached_input;
      cachedSum += bd.cached_input;
      outputSum += bd.output;
    }
  }
  const execUnappliedRetry = Number(dispAgg?.exec_unapplied_retry_tokens || 0);
  const executionTokens = branchTokens + execUnappliedRetry;
  const oversightTokens = Math.max(Number(dispAgg?.oversight_tokens || 0), overseerLiveSum);
  const retryTokens = Number(dispAgg?.retry_superseded_tokens || 0);
  const unconfirmedCount = Math.max(branchUnconfirmed, Number(dispAgg?.disp_unconfirmed || 0));
  const totalTokens = executionTokens + oversightTokens;
  const inputAll = uncachedSum + cachedSum;
  const cacheHitRatio = inputAll > 0 ? Number((cachedSum / inputAll).toFixed(4)) : null;
  const billableNetTokens = hasBreakdown ? (uncachedSum + outputSum) : null;
  const status = autoPaused.length > 0
    ? 'failsafe_paused'
    : pendingReviews > 0
      ? 'review_requested'
      : 'healthy';
  return {
    status,
    total_tokens: totalTokens,
    execution_tokens: executionTokens,
    oversight_tokens: oversightTokens,
    retry_tokens: retryTokens,
    unconfirmed_count: unconfirmedCount,
    pending_reviews: pendingReviews,
    auto_paused_branches: autoPaused,
    hard_token_cutoff: null,
    has_breakdown: hasBreakdown,
    uncached_input_tokens: hasBreakdown ? uncachedSum : null,
    cached_input_tokens: hasBreakdown ? cachedSum : null,
    output_tokens: hasBreakdown ? outputSum : null,
    billable_net_tokens: billableNetTokens,
    cache_hit_ratio: cacheHitRatio,
    by_branch: byBranch,
  };
}

async function refreshGuardrailTotals(cx, workflowId) {
  const state = await computeWorkflowTokenLedger(cx, workflowId);
  await cx.query('UPDATE tuning_workflows SET guardrail_state=$2, updated_at=now() WHERE id=$1', [workflowId, JSON.stringify(state)]);
  return state;
}

function hydrateBranch(branch, taskNumber) {
  const skills = Array.isArray(branch.skills_json) && branch.skills_json.length
    ? branch.skills_json
    : (branch.skill_ref ? [branch.skill_ref] : ['agent-led-inference-tuner']);
  const steps = Array.isArray(branch.step_flow_json) && branch.step_flow_json.length
    ? branch.step_flow_json
    : buildSkillStepFlow({ role: branch.role, track: branch.track, skills, design_ready: branch.design_ready, status: branch.status });
  const rt = branch.runtime_context_json && Object.keys(branch.runtime_context_json).length
    ? { ...defaultRuntimeContext(taskNumber, branch), ...branch.runtime_context_json }
    : defaultRuntimeContext(taskNumber, branch);
  return {
    ...branch,
    skills_json: skills,
    step_flow_json: steps,
    runtime_context_json: rt,
    handoff_history_json: Array.isArray(branch.handoff_history_json) ? branch.handoff_history_json : [],
  };
}

export function computeWorkflowLiveness(workflow, branches = [], pendingDispatchesCount = 0) {
  const wfStatus = String(workflow?.status || 'running');
  const brs = Array.isArray(branches) ? branches : [];
  const workers = brs.filter(b => b.role !== 'master' && b.track !== 'lead');
  const executableWorkers = workers.filter(b => (
    ['running', 'idle', 'waiting_answer'].includes(b.status)
    && !(b.track === 'track_formal' && !b.design_ready)
    && b.runtime_context_json?.never_started !== true
  ));
  const runningBranches = brs.filter(b => b.status === 'running');
  const waitingBranches = brs.filter(b => b.status === 'waiting_answer');
  const quarantinedBranches = brs.filter(b => b.status === 'quarantined' || Number(b.quarantined_leases_count || 0) > 0);
  const cancelledPrimaryTrunks = workers
    .filter(b => !b.parent_branch_key && b.status === 'cancelled')
    .map(b => ({
      branch_key: b.branch_key,
      title: b.title || b.branch_key,
      status: b.status,
      reason: String(b.runtime_context_json?.termination_reason || b.last_summary || '').slice(0, 260),
    }));
  const recoverablePrimaryTrunks = workers
    .filter(b => !b.parent_branch_key && ['cancelled', 'completed'].includes(b.status))
    .map(b => ({
      branch_key: b.branch_key,
      title: b.title || b.branch_key,
      status: b.status,
      reason: String(b.runtime_context_json?.termination_reason || b.last_summary || '').slice(0, 260),
    }));
  const pendingCnt = Math.max(0, Number(pendingDispatchesCount || 0));
  const lastActivityMs = Math.max(
    Date.parse(String(workflow?.updated_at || '')) || 0,
    ...brs.map(b => Math.max(
      Date.parse(String(b.updated_at || '')) || 0,
      Date.parse(String(b.runtime_context_json?.live_sync_at || '')) || 0,
    )),
  );
  const lastActivityAt = lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : null;

  let state = wfStatus;
  if (wfStatus === 'running') {
    if (quarantinedBranches.length > 0) {
      state = 'quarantined';
    } else if (workers.length > 0 && executableWorkers.length === 0 && runningBranches.length === 0 && pendingCnt === 0) {
      state = 'stalled_no_workers';
    } else if (runningBranches.length > 0 || pendingCnt > 0) {
      state = 'active_running';
    } else if (waitingBranches.length > 0) {
      state = 'waiting_answer';
    } else {
      state = 'idle_no_sessions';
    }
  }
  return {
    state,
    running_sessions: runningBranches.length,
    pending_dispatches: pendingCnt,
    executable_workers: executableWorkers.length,
    total_workers: workers.length,
    cancelled_primary_trunks: cancelledPrimaryTrunks,
    recoverable_primary_trunks: recoverablePrimaryTrunks,
    last_activity_at: lastActivityAt,
  };
}

export async function listWorkflows(actor) {
  await ensureTuningSchema();
  const visibleWfIds = await listVisibleWorkflowIdsForActor(db, actor);
  if (visibleWfIds && visibleWfIds.size === 0) {
    const poolInfo = await getDynamicResourcePool(db, actor);
    const orgMembers = await many(`SELECT id, name, role FROM members WHERE active=true ORDER BY id`);
    return {
      workflows: [],
      die_pool: poolInfo.die_pool,
      resources: poolInfo.resources,
      lease_history: poolInfo.lease_history,
      projects: await projects(db, actor),
      members: orgMembers,
    };
  }
  const rows = visibleWfIds
    ? await many(
        `SELECT w.*, t.number AS task_number, t.status AS task_status, p.name AS project_name
         FROM tuning_workflows w
         JOIN tasks t ON t.id = w.task_id
         JOIN projects p ON p.id = w.project_id
         JOIN (${projectRoles}) a ON a.project_id = w.project_id
         WHERE ${visibleTask} AND w.id = ANY($2::uuid[])
         ORDER BY w.updated_at DESC LIMIT 50`,
        [actor.id, [...visibleWfIds]],
      )
    : await many(
        `SELECT w.*, t.number AS task_number, t.status AS task_status, p.name AS project_name
         FROM tuning_workflows w
         JOIN tasks t ON t.id = w.task_id
         JOIN projects p ON p.id = w.project_id
         JOIN (${projectRoles}) a ON a.project_id = w.project_id
         WHERE ${visibleTask}
         ORDER BY w.updated_at DESC LIMIT 50`,
        [actor.id],
      );
  const branches = rows.length
    ? await many('SELECT * FROM tuning_branches WHERE workflow_id = ANY($1::uuid[]) ORDER BY CASE role WHEN \'master\' THEN 0 WHEN \'framework\' THEN 1 WHEN \'operator\' THEN 2 ELSE 3 END, branch_key', [rows.map(r => r.id)])
    : [];
  const openWaits = rows.length
    ? await many(`SELECT id, workflow_id, from_branch, to_branch, question, created_at FROM tuning_waits WHERE workflow_id = ANY($1::uuid[]) AND status='open' ORDER BY created_at DESC`, [rows.map(r => r.id)])
    : [];
  const allOverseers = rows.length
    ? await many(`SELECT id, workflow_id, overseer_member_id, invited_by, scope, status, agent_id, agent_name, agent_kind, harness, last_review_at, note, auto_state_json, created_at FROM tuning_overseers WHERE workflow_id = ANY($1::uuid[]) AND status IN ('pending_acceptance','active') ORDER BY created_at DESC`, [rows.map(r => r.id)])
    : [];
  const openFindings = rows.length
    ? await many(`SELECT id, workflow_id, overseer_id, overseer_member_id, objective_version, target_scope, category, severity, title, status, created_at FROM tuning_oversight_findings WHERE workflow_id = ANY($1::uuid[]) AND status IN ('open','acknowledged') ORDER BY created_at DESC`, [rows.map(r => r.id)])
    : [];
  const dispTokenRows = rows.length
    ? await many(
        `SELECT workflow_id,
                COALESCE(SUM(CASE WHEN COALESCE((payload_json->'extra'->>'oversight_mode')::boolean, false)
                                 THEN COALESCE((result_json->>'tokens_delta')::bigint, 0) ELSE 0 END), 0)::bigint AS oversight_tokens,
                COALESCE(SUM(CASE WHEN NOT COALESCE((payload_json->'extra'->>'oversight_mode')::boolean, false)
                                   AND status IN ('superseded','failed')
                                   AND COALESCE((result_json->>'branch_tokens_applied')::boolean, false) = false
                                 THEN COALESCE((result_json->>'tokens_delta')::bigint, 0) ELSE 0 END), 0)::bigint AS exec_unapplied_retry_tokens,
                COALESCE(SUM(CASE WHEN status IN ('superseded','failed')
                                 THEN COALESCE((result_json->>'tokens_delta')::bigint, 0) ELSE 0 END), 0)::bigint AS retry_tokens,
                COUNT(*) FILTER (WHERE COALESCE((result_json->>'usage_unconfirmed')::boolean, false))::int AS disp_unconfirmed,
                COUNT(*) FILTER (WHERE status IN ('pending','claimed'))::int AS pending_dispatches
         FROM tuning_dispatches
         WHERE workflow_id = ANY($1::uuid[])
         GROUP BY workflow_id`,
        [rows.map(r => r.id)],
      )
    : [];
  const dispTokByWf = new Map(dispTokenRows.map(r => [r.workflow_id, r]));
  const taskNumByWf = new Map(rows.map(r => [r.id, r.task_number]));
  const byWf = new Map();
  for (const b of branches) {
    if (!byWf.has(b.workflow_id)) byWf.set(b.workflow_id, []);
    byWf.get(b.workflow_id).push(hydrateBranch(b, taskNumByWf.get(b.workflow_id)));
  }
  const waitsByWf = new Map();
  for (const w of openWaits) {
    if (!waitsByWf.has(w.workflow_id)) waitsByWf.set(w.workflow_id, []);
    waitsByWf.get(w.workflow_id).push(w);
  }
  const overseersByWf = new Map();
  for (const ov of allOverseers) {
    if (!overseersByWf.has(ov.workflow_id)) overseersByWf.set(ov.workflow_id, []);
    overseersByWf.get(ov.workflow_id).push(ov);
  }
  const findingsByWf = new Map();
  for (const f of openFindings) {
    if (!findingsByWf.has(f.workflow_id)) findingsByWf.set(f.workflow_id, []);
    findingsByWf.get(f.workflow_id).push(f);
  }
  const poolInfo = redactPoolForVisibleWorkflows(await getDynamicResourcePool(), visibleWfIds);
  const orgMembers = await many(`SELECT id, name, role FROM members WHERE active=true ORDER BY id`);
  return {
    workflows: rows.map(w => {
      const liveCand = (['waiting_review', 'completed'].includes(w.status) && w.delivery_review_json?.snapshot?.candidate)
        ? w.delivery_review_json.snapshot.candidate
        : w.current_best_json;
      const gEval = evaluateGoalMet(w.objective_json, liveCand, w.objective_version);
      const coState = evaluateCloseoutState(w, gEval, liveCand, { useFrozenSnapshot: ['waiting_review', 'completed'].includes(w.status) });
      const wfBranches = byWf.get(w.id) || [];
      const wfOverseers = overseersByWf.get(w.id) || [];
      const perms = resolveWorkflowPermission(actor, w, wfBranches, wfOverseers);
      if (!perms.can_view) return null;
      const wfOpenFindings = (findingsByWf.get(w.id) || []).filter(f => Number(f.objective_version) === Number(w.objective_version));
      const pendingDelegationsForMe = wfBranches.filter(b => b.delegation_status === 'pending_acceptance' && b.delegation_json?.to_member_id === actor.id);
      const pendingOversightForMe = wfOverseers.filter(ov => ov.status === 'pending_acceptance' && ov.overseer_member_id === actor.id);
      const dt = dispTokByWf.get(w.id) || {};
      const branchTokSum = wfBranches.reduce((s, b) => s + Number(b.tokens_used || 0), 0);
      const execTok = branchTokSum + Number(dt.exec_unapplied_retry_tokens || 0);
      const ovLiveSum = wfOverseers.reduce((s, ov) => s + Math.max(0, Number(ov.auto_state_json?.live_tokens_used || 0)), 0);
      const ovTok = Math.max(Number(dt.oversight_tokens || 0), ovLiveSum);
      const retryTok = Number(dt.retry_tokens || 0);
      let uncachedSum = 0;
      let cachedSum = 0;
      let outputSum = 0;
      let hasBreakdown = false;
      for (const b of wfBranches) {
        const bd = extractBreakdown(b.runtime_context_json?.token_breakdown);
        if (bd) { hasBreakdown = true; uncachedSum += bd.uncached_input; cachedSum += bd.cached_input; outputSum += bd.output; }
      }
      for (const ov of wfOverseers) {
        const bd = extractBreakdown(ov.auto_state_json?.token_breakdown);
        if (bd) { hasBreakdown = true; uncachedSum += bd.uncached_input; cachedSum += bd.cached_input; outputSum += bd.output; }
      }
      const billableNet = hasBreakdown ? (uncachedSum + outputSum) : null;
      const cacheRatio = (uncachedSum + cachedSum) > 0 ? Number((cachedSum / (uncachedSum + cachedSum)).toFixed(4)) : null;
      const unconfCnt = Math.max(
        wfBranches.filter(b => Boolean(b.runtime_context_json?.usage_unconfirmed)).length,
        Number(dt.disp_unconfirmed || 0),
      );
      const mergedGuardrail = {
        ...(w.guardrail_state || {}),
        total_tokens: execTok + ovTok,
        execution_tokens: execTok,
        oversight_tokens: ovTok,
        retry_tokens: retryTok,
        unconfirmed_count: unconfCnt,
        hard_token_cutoff: null,
        has_breakdown: hasBreakdown,
        billable_net_tokens: billableNet,
        cache_hit_ratio: cacheRatio,
      };
      const wfLiveness = computeWorkflowLiveness(w, wfBranches, Number(dt.pending_dispatches || 0));
      return {
        ...w,
        liveness: wfLiveness,
        guardrail_state: mergedGuardrail,
        token_ledger: {
          total_tokens: execTok + ovTok,
          execution_tokens: execTok,
          oversight_tokens: ovTok,
          retry_tokens: retryTok,
          unconfirmed_count: unconfCnt,
          hard_token_cutoff: null,
          has_breakdown: hasBreakdown,
          uncached_input_tokens: hasBreakdown ? uncachedSum : null,
          cached_input_tokens: hasBreakdown ? cachedSum : null,
          output_tokens: hasBreakdown ? outputSum : null,
          billable_net_tokens: billableNet,
          cache_hit_ratio: cacheRatio,
        },
        branches: wfBranches,
        open_waits: waitsByWf.get(w.id) || [],
        overseers: wfOverseers,
        open_oversight_findings: wfOpenFindings,
        open_oversight_blockers_count: wfOpenFindings.filter(f => f.severity === 'blocker').length,
        pending_delegations_for_me: pendingDelegationsForMe.map(b => ({ branch_key: b.branch_key, title: b.title, delegation: b.delegation_json })),
        pending_oversight_for_me: pendingOversightForMe,
        goal_evaluation: gEval,
        closeout_state: coState,
        permissions: perms,
      };
    }).filter(Boolean),
    die_pool: poolInfo.die_pool,
    resources: poolInfo.resources,
    lease_history: poolInfo.lease_history,
    projects: await projects(db, actor),
    members: orgMembers,
  };
}

export async function getDynamicResourcePool(cx = db, actor = null) {
  await ensureTuningSchema();
  const resRows = await many(
    `SELECT id, label, node, cards, tags, verification, checked_at
     FROM resources
     ORDER BY label ASC`,
    [],
    cx,
  );
  const live = await many(
    `SELECT l.*, w.title AS workflow_title, t.number AS task_number
     FROM tuning_leases l
     JOIN tuning_workflows w ON w.id = l.workflow_id
     JOIN tasks t ON t.id = w.task_id
     WHERE l.state IN ('active','stopping','quarantined') AND w.status NOT IN ('completed','aborted')
     ORDER BY l.server_id, l.die_id`,
    [],
    cx,
  );
  const history = await many(
    `SELECT l.id, l.workflow_id, t.number AS task_number, w.title AS workflow_title,
            l.branch_key, l.server_id, l.die_id, l.state, l.updated_at
     FROM tuning_leases l
     JOIN tuning_workflows w ON w.id = l.workflow_id
     JOIN tasks t ON t.id = w.task_id
     WHERE l.state IN ('released','preempted')
     ORDER BY l.updated_at DESC LIMIT 40`,
    [],
    cx,
  );
  const leaseMap = new Map(live.map(l => [`${l.server_id}:${l.die_id}`, l]));
  const die_pool = [];
  const resources = [];
  for (const r of resRows) {
    const chip = chipFromTags(r.tags, r.node, r.label);
    // J07: Respect explicitly empty accelerator card list (e.g., CPU-only hosts) — never invent 8 fake NPU cards!
    const cards = Array.isArray(r.cards) ? r.cards : ['0', '1', '2', '3', '4', '5', '6', '7'];
    let busyCount = 0;
    const slotList = cards.map((c, idx) => {
      const die = parseCardDie(c, idx);
      const lease = leaseMap.get(`${r.node}:${die}`);
      if (lease) busyCount++;
      const slot = {
        resource_id: r.id,
        resource_label: r.label,
        server: r.node,
        chip,
        die,
        state: lease ? lease.state : 'idle',
        workflow_id: lease?.workflow_id || null,
        task_number: lease?.task_number || null,
        workflow_title: lease?.workflow_title || null,
        branch_key: lease?.branch_key || null,
        generation: lease?.generation || 0,
        expires_at: lease?.expires_at || null,
      };
      die_pool.push(slot);
      return slot;
    });
    resources.push({
      id: r.id,
      label: r.label,
      node: r.node,
      chip,
      cards,
      tags: r.tags || [],
      verification: r.verification,
      checked_at: r.checked_at,
      total_dies: slotList.length,
      busy_dies: busyCount,
      idle_dies: slotList.length - busyCount,
    });
  }
  const out = { die_pool, resources, lease_history: history };
  if (actor && !isWorkflowAdminOrSystem(actor)) {
    const visibleWfIds = await listVisibleWorkflowIdsForActor(cx, actor);
    return redactPoolForVisibleWorkflows(out, visibleWfIds);
  }
  return out;
}

export async function getDiePoolStatus(cx = db) {
  const { die_pool } = await getDynamicResourcePool(cx);
  return die_pool;
}

function redactHistoryLinks(value) {
  if (Array.isArray(value)) return value.map(redactHistoryLinks);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [
    key, ['session_url', 'from_session_url', 'codexweb_origin'].includes(key) ? null : redactHistoryLinks(field),
  ]));
}

function extractReportHeadline(md, fallback = '整体进展汇报') {
  const lines = String(md || '').split('\n').map(l => l.trim()).filter(Boolean);
  for (const l of lines) {
    if (/^\|/.test(l) || /^---+$/.test(l)) continue;
    const clean = l.replace(/^#+\s*/, '').replace(/\*\*/g, '').replace(/^[\u{1F300}-\u{1FAFF}\u2600-\u27BF]+\s*/u, '').trim();
    if (clean.length >= 4) return clean.slice(0, 96);
  }
  return fallback;
}

function buildWorkflowProgressReport(workflow, branches, events, experiments, goalEval) {
  const evList = Array.isArray(events) ? events : [];
  const expList = Array.isArray(experiments) ? experiments : [];
  const obj = workflow?.objective_json && typeof workflow.objective_json === 'object' ? workflow.objective_json : {};

  const toReportItem = (ev, isLead) => {
    const md = String(ev?.detail_json?.summary || ev?.message || '').trim();
    return {
      id: String(ev.id),
      branch_key: String(ev.branch_key || 'lead'),
      actor_id: ev.actor_id || null,
      created_at: ev.created_at || null,
      objective_version: Number(ev.detail_json?.objective_version || workflow.objective_version || 1),
      is_lead_official: Boolean(isLead),
      source_kind: String(ev.kind || 'milestone'),
      headline: extractReportHeadline(md, isLead ? '主控整体进展汇报' : `${ev.branch_key || '分支'} 实测汇报`),
      markdown: md,
    };
  };

  const leadReports = evList
    .filter(ev => ev.kind === 'overall_report' || (ev.kind === 'milestone' && ev.branch_key === 'lead'))
    .map(ev => toReportItem(ev, true))
    .filter(r => r.markdown.length >= 30);

  const branchMilestones = evList
    .filter(ev => ev.kind === 'milestone' && ev.branch_key !== 'lead')
    .map(ev => toReportItem(ev, false))
    .filter(r => r.markdown.length >= 20);

  let latest = null;
  let history = [];
  if (leadReports.length > 0) {
    latest = leadReports[0];
    history = leadReports.slice(0, 20);
  } else if (branchMilestones.length > 0) {
    latest = branchMilestones[0];
    history = branchMilestones.slice(0, 20);
  } else {
    // Synthesize a clean baseline/objective report when no milestone has been posted yet
    const lines = [];
    lines.push(`### 🎯 任务目标与测试口径 (v${workflow.objective_version || 1})`);
    if (obj.goal_prompt) {
      lines.push(String(obj.goal_prompt).trim());
    } else if (obj.ttft_ms != null || obj.tpot_ms != null || obj.throughput_tps != null) {
      lines.push(`- 量化验收阈值：TTFT ≤ **${obj.ttft_ms ?? '—'} ms** · TPOT ≤ **${obj.tpot_ms ?? '—'} ms** · 吞吐 ≥ **${obj.throughput_tps ?? '—'} tok/s** · 精度门禁：${obj.accuracy_gate || '严格通过'}`);
    } else {
      lines.push('按任务目标与交付证据核验。');
    }
    const validExps = expList.filter(ex => Number(ex.objective_version) === Number(workflow.objective_version) && !ex.stale_for_objective).slice(0, 12);
    lines.push('');
    lines.push('### 📊 当前已采集实验数据');
    if (validExps.length > 0) {
      lines.push('| 实验名称 | 分支 | TTFT (ms) | TPOT (ms) | 吞吐 (tok/s) | 精度 |');
      lines.push('| --- | --- | ---: | ---: | ---: | --- |');
      for (const ex of validExps) {
        const m = ex.metrics_json || {};
        lines.push(`| ${ex.run_label || ex.id.slice(0, 8)} | \`${ex.branch_key}\` | ${m.ttft_ms ?? '—'} | ${m.tpot_ms ?? '—'} | ${m.throughput_tps ?? '—'} | ${ex.accuracy_ok ? '✅ 通过' : '❌ 未通过'} |`);
      }
    } else {
      lines.push('> 尚未收到主控发布的正式阶段测试汇报。主控或执行分支完成首轮实测后，此处将自动展示基于目标测试口径的完整数字汇报；也可点击右上角「请主控刷新总报告」立即汇总。');
    }
    if (goalEval && Array.isArray(goalEval.reasons) && goalEval.reasons.length > 0) {
      lines.push('');
      lines.push('### 🧭 距离总目标差距');
      for (const r of goalEval.reasons) lines.push(`- ${r}`);
    }
    latest = {
      id: `synth-${workflow.id}-v${workflow.objective_version || 1}`,
      branch_key: 'lead',
      actor_id: workflow.created_by || null,
      created_at: workflow.updated_at || workflow.created_at || null,
      objective_version: Number(workflow.objective_version || 1),
      is_lead_official: false,
      source_kind: 'synthesized',
      headline: '首轮完整测试报告待主控发布',
      markdown: lines.join('\n'),
    };
  }

  const latestMs = latest?.created_at ? Date.parse(String(latest.created_at)) : 0;
  const newerBranchMilestones = latest?.is_lead_official && latestMs
    ? branchMilestones.filter(m => m.created_at && Date.parse(String(m.created_at)) > latestMs).slice(0, 6)
    : [];

  return {
    latest,
    history,
    newer_branch_milestones: newerBranchMilestones,
  };
}

export async function getWorkflowDetail(actor, workflowId) {
  await ensureTuningSchema();
  return transaction(async cx => {
    const workflow = await requireWorkflowAccess(cx, actor, workflowId);
    const branches = await many('SELECT * FROM tuning_branches WHERE workflow_id=$1 ORDER BY CASE role WHEN \'master\' THEN 0 WHEN \'framework\' THEN 1 WHEN \'operator\' THEN 2 ELSE 3 END, branch_key', [workflowId], cx);
    const leases = await many('SELECT * FROM tuning_leases WHERE workflow_id=$1 ORDER BY updated_at DESC, server_id, die_id', [workflowId], cx);
    const events = await many('SELECT * FROM tuning_events WHERE workflow_id=$1 ORDER BY id DESC LIMIT 150', [workflowId], cx);
    const waits = await many('SELECT * FROM tuning_waits WHERE workflow_id=$1 ORDER BY created_at DESC LIMIT 60', [workflowId], cx);
    const experiments = await many('SELECT * FROM tuning_experiments WHERE workflow_id=$1 ORDER BY created_at DESC LIMIT 60', [workflowId], cx);
    const dispatches = await many('SELECT * FROM tuning_dispatches WHERE workflow_id=$1 ORDER BY created_at DESC LIMIT 40', [workflowId], cx);
    const poolInfo = await getDynamicResourcePool(cx, actor);
    const goalEval = evaluateGoalMet(workflow.objective_json, workflow.current_best_json, workflow.objective_version);
    const acceptanceEligibility = await computeAcceptanceEligibility(cx, workflowId, workflow.objective_version);
    // J02 & J05 & J09: Unpaged authoritative server-side aggregates per branch for the current objective version!
    const allEligibleExps = await fetchEligibleExperiments(cx, workflowId, workflow.objective_version);
    const eligibleByBranch = new Map();
    for (const ex of allEligibleExps) {
      if (!eligibleByBranch.has(ex.branch_key)) eligibleByBranch.set(ex.branch_key, []);
      eligibleByBranch.get(ex.branch_key).push(ex);
    }
    // L14 & M01: Count ONLY actual executed model turns uniquely by dispatch ID (NEVER count bind-only dsh_turn or handoff_resume where model_turn_executed=false!)
    const turnCountRows = await many(
      `SELECT branch_key, count(DISTINCT id)::int AS turns_count
       FROM tuning_dispatches
       WHERE workflow_id=$1
         AND status='acked'
         AND COALESCE(objective_version, (payload_json->>'objective_version')::int, 1) = $2
         AND action IN ('dsh_turn', 'handoff_resume')
         AND (
           COALESCE((result_json->>'model_turn_executed')::boolean, false) = true
           OR (
             COALESCE(result_json->>'model_turn_executed', '') = ''
             AND (
               COALESCE((result_json->>'tokens_delta')::bigint, 0) > 0
               OR COALESCE((result_json->>'usage_unconfirmed')::boolean, false) = true
             )
           )
         )
       GROUP BY branch_key`,
      [workflowId, workflow.objective_version],
      cx,
    );
    const turnsByBranch = new Map(turnCountRows.map(r => [r.branch_key, Number(r.turns_count || 0)]));
    const expAggRows = await many(
      `SELECT branch_key,
              count(*)::int AS experiments_count,
              count(*) FILTER (WHERE COALESCE(config_json->>'repeats', '') ~ '^[1-9][0-9]*$')::int AS repeats_reported_batches,
              count(*) FILTER (WHERE NOT (COALESCE(config_json->>'repeats', '') ~ '^[1-9][0-9]*$'))::int AS repeats_missing_batches,
              COALESCE(SUM(CASE WHEN COALESCE(config_json->>'repeats', '') ~ '^[1-9][0-9]*$' THEN (config_json->>'repeats')::int ELSE 0 END), 0)::int AS repeats_sum
       FROM tuning_experiments
       WHERE workflow_id=$1 AND objective_version=$2 AND stale_for_objective = false
       GROUP BY branch_key`,
      [workflowId, workflow.objective_version],
      cx,
    );
    const totalExpRow = await one(
      `SELECT count(*)::int AS cnt FROM tuning_experiments WHERE workflow_id=$1`,
      [workflowId],
      cx,
    );
    const totalExperimentsCount = Number(totalExpRow?.cnt || experiments.length);
    const expAggByBranch = new Map(expAggRows.map(r => {
      const cnt = Number(r.experiments_count || 0);
      const missing = Number(r.repeats_missing_batches || 0);
      const sum = Number(r.repeats_sum || 0);
      return [r.branch_key, {
        experiments_count: cnt,
        repeats_count: cnt > 0 && missing === 0 ? sum : null,
        repeats_known_sum: sum,
        repeats_reported_batches: Number(r.repeats_reported_batches || 0),
        repeats_missing_batches: missing,
      }];
    }));

    const qLeasesByBranch = new Map();
    const activeLeasesByBranch = new Map();
    const stoppingLeasesByBranch = new Map();
    for (const l of leases) {
      if (l.state === 'quarantined') {
        if (!qLeasesByBranch.has(l.branch_key)) qLeasesByBranch.set(l.branch_key, []);
        qLeasesByBranch.get(l.branch_key).push(l);
      } else if (l.state === 'active') {
        if (!activeLeasesByBranch.has(l.branch_key)) activeLeasesByBranch.set(l.branch_key, []);
        activeLeasesByBranch.get(l.branch_key).push(l);
      } else if (l.state === 'stopping') {
        if (!stoppingLeasesByBranch.has(l.branch_key)) stoppingLeasesByBranch.set(l.branch_key, []);
        stoppingLeasesByBranch.get(l.branch_key).push(l);
      }
    }
    const openWaitsByBranch = new Map();
    for (const w of waits) {
      if (w.status === 'open') {
        openWaitsByBranch.set(w.from_branch, (openWaitsByBranch.get(w.from_branch) || 0) + 1);
      }
    }
    const remoteReader = workflow.target_agent_kind === 'external' && workflow.target_agent_id
      ? (rel) => readCodexWebFile(actor, workflow.target_agent_id, rel).catch(() => null)
      : null;

    const grants = await many(
      `SELECT id, workflow_id, scope_kind, scope_ref, grantor_member_id, agent_id, agent_name, agent_kind, auth_mode, status, auth_verified, granted_at, revoked_at, revoked_by
       FROM tuning_codexweb_grants WHERE workflow_id=$1 ORDER BY granted_at DESC`,
      [workflowId],
      cx,
    );
    const activeGrantById = new Map(grants.filter(g => g.status === 'active').map(g => [g.id, g]));
    const overseers = await many(
      `SELECT * FROM tuning_overseers WHERE workflow_id=$1 ORDER BY created_at DESC`,
      [workflowId],
      cx,
    );
    const oversightFindings = await many(
      `SELECT * FROM tuning_oversight_findings WHERE workflow_id=$1 ORDER BY CASE severity WHEN 'blocker' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, created_at DESC LIMIT 80`,
      [workflowId],
      cx,
    );
    const orgMembers = await many(
      `SELECT id, name, role FROM members WHERE active=true ORDER BY id`,
      [],
      cx,
    );
    const memberNameById = new Map(orgMembers.map(m => [m.id, m.name]));

    const nowMs = Date.now();
    const hydratedBranches = await Promise.all(branches.map(async b => {
      const hydrated = hydrateBranch(b, workflow.task_number);
      const qLeases = qLeasesByBranch.get(b.branch_key) || [];
      const aLeases = activeLeasesByBranch.get(b.branch_key) || [];
      const sLeases = stoppingLeasesByBranch.get(b.branch_key) || [];
      // J06: Evaluate external job heartbeat expiration without mutating DB on read
      let effectiveRt = hydrated.runtime_context_json || {};
      if (effectiveRt.external_job && ['started', 'heartbeat', 'running', 'stopping'].includes(effectiveRt.external_job.status)) {
        const ej = effectiveRt.external_job;
        const expAt = ej.heartbeat_expires_at
          ? Date.parse(ej.heartbeat_expires_at)
          : (ej.heartbeat_ttl_sec && ej.updated_at ? Date.parse(ej.updated_at) + Number(ej.heartbeat_ttl_sec) * 1000 : NaN);
        if (Number.isFinite(expAt) && nowMs > expAt) {
          effectiveRt = { ...effectiveRt, external_job: { ...ej, status: 'stale' } };
        }
      }
      const activeGrant = b.codexweb_grant_id ? (activeGrantById.get(b.codexweb_grant_id) || null) : null;
      // Privacy boundary: Interactive CodexWeb browser launch & raw session_url belong STRICTLY to the CodexWeb owner!
      // Machine-to-machine A2A orchestration continues via server-side grant; other humans (including workflow lead/admin) NEVER get interactive jump links.
      const branchCodexWebOwnerId = String(
        activeGrant?.grantor_member_id
        || (b.delegation_status === 'accepted' && b.assignee_member_id ? b.assignee_member_id : '')
        || b.target_agent_owner_id
        || workflow.created_by
        || '',
      );
      const canOpenBranchCodexWeb = Boolean(branchCodexWebOwnerId && String(actor.id) === branchCodexWebOwnerId);
      const safeHandoffHistory = Array.isArray(hydrated.handoff_history_json)
        ? hydrated.handoff_history_json.map(h => (
            !h || typeof h !== 'object'
              ? h
              : { ...h, from_session_url: null }
          ))
        : hydrated.handoff_history_json;
      const hydratedWithCounts = {
        ...hydrated,
        codexweb_owner_id: branchCodexWebOwnerId || null,
        can_open_codexweb: canOpenBranchCodexWeb,
        session_url: canOpenBranchCodexWeb ? hydrated.session_url : null,
        handoff_history_json: safeHandoffHistory,
        runtime_context_json: effectiveRt,
        quarantined_leases_count: qLeases.length,
        quarantined_leases: qLeases,
        active_leases_count: aLeases.length,
        stopping_leases_count: sLeases.length,
        has_open_waits: (openWaitsByBranch.get(b.branch_key) || 0) > 0,
        assignee_member_name: b.assignee_member_id ? (memberNameById.get(b.assignee_member_id) || b.assignee_member_id) : null,
        delegation_grant: activeGrant ? {
          id: activeGrant.id,
          grantor_member_id: activeGrant.grantor_member_id,
          grantor_member_name: memberNameById.get(activeGrant.grantor_member_id) || activeGrant.grantor_member_id,
          agent_id: activeGrant.agent_id,
          agent_name: activeGrant.agent_name,
          agent_kind: activeGrant.agent_kind,
          auth_mode: activeGrant.auth_mode,
          auth_verified: Boolean(activeGrant.auth_verified),
          status: activeGrant.status,
          granted_at: activeGrant.granted_at,
        } : null,
      };
      const boundSkills = Array.isArray(hydrated.skills_json) && hydrated.skills_json.length
        ? hydrated.skills_json.map(String)
        : [hydrated.skill_ref || 'agent-led-inference-tuner'];
      const primarySkill = boundSkills[0] || 'agent-led-inference-tuner';
      const compiled = await resolveAndCompileSkillGraph(primarySkill, {
        projectPath: hydrated.project_path || '',
        remoteReadFile: remoteReader,
        remoteCacheKey: workflow.target_agent_id || 'managed-default',
      });
      const skillVersions = await resolveSkillVersions(boundSkills, {
        projectPath: hydrated.project_path || '',
        remoteReadFile: remoteReader,
        remoteCacheKey: workflow.target_agent_id || 'managed-default',
      });
      // J02: Score THIS branch's own candidate independently — NEVER reuse workflow global goalEval.met!
      const branchCandidate = pickBestCandidateFromRows(
        eligibleByBranch.get(b.branch_key) || [],
        workflow.objective_json,
        workflow.objective_version,
      );
      const branchGoalMet = Boolean(
        branchCandidate && evaluateGoalMet(workflow.objective_json, branchCandidate, workflow.objective_version).met,
      );
      const expAgg = expAggByBranch.get(b.branch_key) || {
        experiments_count: 0,
        repeats_count: null,
        repeats_known_sum: 0,
        repeats_reported_batches: 0,
        repeats_missing_batches: 0,
      };
      const branchCounts = {
        turns_count: turnsByBranch.get(b.branch_key) || 0,
        experiments_count: expAgg.experiments_count,
        repeats_count: expAgg.repeats_count,
        repeats_known_sum: expAgg.repeats_known_sum,
        repeats_reported_batches: expAgg.repeats_reported_batches,
        repeats_missing_batches: expAgg.repeats_missing_batches,
      };
      const skillGraph = projectLiveSkillGraph(compiled, {
        branch: hydratedWithCounts,
        workflow,
        experiments,
        waits,
        dispatches,
        branchCandidate,
        branchGoalMet,
        branchCounts,
      });
      return {
        ...hydratedWithCounts,
        skill_graph: skillGraph,
        skill_versions: skillVersions,
      };
    }));
    const metricComparison = buildServerMetricComparison(allEligibleExps, workflow, hydratedBranches);
    // L11: Server-authoritative experiment eligibility map & baseline ID so UI NEVER diverges from server acceptance rules!
    const eligibleIdSet = new Set(allEligibleExps.map(r => String(r.id)));
    const branchByKey = new Map(hydratedBranches.map(b => [b.branch_key, b]));
    const experimentEligibility = {};
    for (const ex of experiments) {
      const sid = String(ex.id);
      if (eligibleIdSet.has(sid)) {
        experimentEligibility[sid] = { eligible: true, reason: '' };
      } else {
        const br = branchByKey.get(ex.branch_key);
        let reason = '不满足正式验收资格';
        if (Number(ex.objective_version) !== Number(workflow.objective_version)) reason = `旧目标 v${ex.objective_version} 已失效`;
        else if (ex.stale_for_objective) reason = '已标记失效';
        else if (ex.config_json?.is_reference_baseline === true) reason = '参考基线';
        else if (ex.config_json?.acceptance_eligible === false) reason = '标记排除验收';
        else if (br?.track === 'track_fast' || ex.config_json?.scope === 'exploratory' || ex.config_json?.exploratory === true) reason = '快速探索/单算子';
        else if (ex.accuracy_ok !== true) reason = '精度未通过或未验证';
        else if (!isValidEvidenceRef(ex.evidence_ref)) reason = '缺少有效证据引用';
        else if (br?.status === 'quarantined' || Number(br?.quarantined_leases_count || 0) > 0) reason = '来源分支已隔离';
        else if (br?.status === 'queued' || (br?.track === 'track_formal' && !br?.design_ready) || br?.runtime_context_json?.never_started) reason = '来源分支未准入/未启动';
        experimentEligibility[sid] = { eligible: false, reason };
      }
    }
    const baseEligibleRow = metricComparison?.baseline
      || allEligibleExps.find(r => r.config_json?.is_baseline === true || String(r.id) === String(workflow.baseline_json?.experiment_id))
      || null;
    const baselineExperimentId = baseEligibleRow ? (baseEligibleRow.experiment_id ?? baseEligibleRow.id ?? null) : null;
    const effectiveCand = (['waiting_review', 'completed'].includes(workflow.status) && workflow.delivery_review_json?.snapshot?.candidate)
      ? workflow.delivery_review_json.snapshot.candidate
      : workflow.current_best_json;
    const closeoutState = evaluateCloseoutState(workflow, goalEval, effectiveCand, {
      useFrozenSnapshot: ['waiting_review', 'completed'].includes(workflow.status),
      currentFingerprint: acceptanceEligibility.eligibility_fingerprint,
    });
    // A12 & Strategy 4: Live authoritative Token Ledger (includes oversight + retry tokens even for historical workflows without mutating DB)
    const tokenLedger = await computeWorkflowTokenLedger(cx, workflowId);
    const isWorkflowOwnerViewer = String(actor.id) === String(workflow.created_by || '');
    const wfRulesResolved = resolveWorkflowRules(workflow, workflow.task_number);
    const pendingDispatchCnt = dispatches.filter(d => ['pending', 'claimed'].includes(d.status)).length;
    const wfLiveness = computeWorkflowLiveness(workflow, hydratedBranches, pendingDispatchCnt);
    const workflowWithLedger = {
      ...workflow,
      liveness: wfLiveness,
      permissions: workflow._permissions,
      codexweb_origin: isWorkflowOwnerViewer ? workflow.codexweb_origin : null,
      effective_orchestration_rules: wfRulesResolved.rules,
      default_orchestration_rules: wfRulesResolved.default_rules,
      orchestration_rules_version: wfRulesResolved.version,
      orchestration_rules_updated_at: wfRulesResolved.updated_at,
      orchestration_rules_is_custom: wfRulesResolved.is_custom,
      effective_remote_storage_root: wfRulesResolved.storage_root,
      default_remote_storage_root: wfRulesResolved.default_storage_root,
      guardrail_state: {
        ...(workflow.guardrail_state || {}),
        ...tokenLedger,
      },
    };

    const hydratedOverseers = overseers.map(ov => {
      const ovGrant = ov.codexweb_grant_id ? (activeGrantById.get(ov.codexweb_grant_id) || null) : null;
      const canOpenOvCodexWeb = String(actor.id) === String(ov.overseer_member_id || '');
      return {
        ...ov,
        codexweb_owner_id: ov.overseer_member_id,
        can_open_codexweb: canOpenOvCodexWeb,
        session_url: canOpenOvCodexWeb ? ov.session_url : null,
        overseer_member_name: memberNameById.get(ov.overseer_member_id) || ov.overseer_member_id,
        invited_by_name: memberNameById.get(ov.invited_by) || ov.invited_by,
        grant: ovGrant ? {
          id: ovGrant.id,
          agent_id: ovGrant.agent_id,
          agent_name: ovGrant.agent_name,
          agent_kind: ovGrant.agent_kind,
          auth_mode: ovGrant.auth_mode,
          auth_verified: Boolean(ovGrant.auth_verified),
          status: ovGrant.status,
          granted_at: ovGrant.granted_at,
        } : null,
      };
    });
    // A branch can change owners. Current assignment cannot authorize old interactive links.
    // Only historical JSON is projected here. Never modify stored payloads or runner input.
    const sanitizedDispatches = dispatches.map(d => ({
      ...d,
      payload_json: redactHistoryLinks(d.payload_json),
      result_json: redactHistoryLinks(d.result_json),
    }));
    const sanitizedEvents = events.map(ev => ({
      ...ev,
      detail_json: redactHistoryLinks(ev.detail_json),
    }));
    const openOversightBlockers = oversightFindings.filter(
      f => Number(f.objective_version) === Number(workflow.objective_version)
        && f.severity === 'blocker'
        && ['open', 'acknowledged'].includes(f.status),
    );
    const progressReport = buildWorkflowProgressReport(workflowWithLedger, hydratedBranches, sanitizedEvents, experiments, goalEval);

    return {
      workflow: workflowWithLedger,
      permissions: workflow._permissions,
      token_ledger: tokenLedger,
      progress_report: progressReport,
      branches: hydratedBranches,
      leases,
      events: sanitizedEvents,
      waits,
      experiments,
      total_experiments_count: totalExperimentsCount,
      eligible_experiment_ids: allEligibleExps.map(r => r.id),
      experiment_eligibility: experimentEligibility,
      baseline_experiment_id: baselineExperimentId,
      dispatches: sanitizedDispatches,
      die_pool: poolInfo.die_pool,
      resources: poolInfo.resources,
      lease_history: poolInfo.lease_history,
      goal_evaluation: goalEval,
      closeout_state: closeoutState,
      acceptance_eligibility: acceptanceEligibility,
      metric_comparison: metricComparison,
      overseers: hydratedOverseers,
      oversight_findings: oversightFindings,
      open_oversight_blockers: openOversightBlockers,
      grants: grants.map(g => ({
        id: g.id,
        scope_kind: g.scope_kind,
        scope_ref: g.scope_ref,
        grantor_member_id: g.grantor_member_id,
        grantor_member_name: memberNameById.get(g.grantor_member_id) || g.grantor_member_id,
        agent_id: g.agent_id,
        agent_name: g.agent_name,
        agent_kind: g.agent_kind,
        auth_mode: g.auth_mode,
        auth_verified: Boolean(g.auth_verified),
        status: g.status,
        granted_at: g.granted_at,
        revoked_at: g.revoked_at,
      })),
      members: orgMembers,
    };
  });
}

/** Direct live Skill Logic Graph lookup for any bound skill (auto-syncs on SKILL.md edit via SHA-256). */
export async function getSkillLogicGraph(actor, { skill, project_path = '', agent_id = 'managed-default' } = {}) {
  const remoteReader = agent_id && agent_id !== 'managed-default'
    ? (rel) => readCodexWebFile(actor, agent_id, rel).catch(() => null)
    : null;
  return resolveAndCompileSkillGraph(String(skill || ''), {
    projectPath: String(project_path || ''),
    remoteReadFile: remoteReader,
    remoteCacheKey: agent_id || 'managed-default',
  });
}

/**
 * Issue a scoped interactive CodexWeb launch URL STRICTLY for the CodexWeb owner themselves!
 * Privacy iron rule: A2A machine orchestration runs server-side via the active grant,
 * but NO other human (neither workflow lead, collaborators, nor admins) may interactively jump
 * into or passwordlessly open another member's private CodexWeb workspace.
 */
export async function launchDelegatedCodexWeb(actor, workflowId, { branch_key = '', overseer_id = '' } = {}) {
  await ensureTuningSchema();
  const resolved = await transaction(async cx => {
    const workflow = await requireWorkflowAccess(cx, actor, workflowId);
    if (branch_key) {
      const b = await one('SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2', [workflowId, String(branch_key)], cx);
      ensure(b, 'NOT_FOUND', `未找到分支 ${branch_key}`, 404);
      ensure(b.codexweb_grant_id, 'NO_ACTIVE_GRANT', `分支 ${branch_key} 尚未绑定同事授权的 CodexWeb`, 404);
      const grant = await one(
        `SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND workflow_id=$2 AND scope_kind='branch' AND scope_ref=$3`,
        [b.codexweb_grant_id, workflowId, b.branch_key],
        cx,
      );
      ensure(grant && grant.status === 'active', 'CODEXWEB_GRANT_REVOKED', '同事的 CodexWeb A2A 授权已撤销或失效', 403);
      ensure(
        String(actor.id) === String(grant.grantor_member_id),
        'CODEXWEB_OWNER_ONLY_LAUNCH',
        `隐私保护：仅该 CodexWeb 归属同事 @${grant.grantor_member_id} 本人可交互式打开其 CodexWeb 会话；主控与其他协作者仅可通过 AgentMesh 服务端 A2A 通道派发指令与查看任务进展`,
        403,
      );
      return { workflow, grant, sessionUrl: b.session_url || '', targetLabel: `分支 ${b.branch_key}` };
    }
    if (overseer_id) {
      const ov = await one('SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2', [String(overseer_id), workflowId], cx);
      ensure(ov, 'NOT_FOUND', '未找到指定的监管 Agent', 404);
      ensure(ov.status === 'active' && ov.codexweb_grant_id, 'NO_ACTIVE_GRANT', '该监管 Agent 尚未激活授权', 409);
      const grant = await one(
        `SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND workflow_id=$2 AND scope_kind='oversight' AND scope_ref=$3`,
        [ov.codexweb_grant_id, workflowId, ov.id],
        cx,
      );
      ensure(grant && grant.status === 'active', 'CODEXWEB_GRANT_REVOKED', '监管同事的 CodexWeb A2A 授权已撤销', 403);
      ensure(
        String(actor.id) === String(grant.grantor_member_id) && String(actor.id) === String(ov.overseer_member_id),
        'CODEXWEB_OWNER_ONLY_LAUNCH',
        `隐私保护：仅监管同事 @${ov.overseer_member_id} 本人可交互式打开其监管 CodexWeb 会话；主控与其他协作者禁止免登录跳转访问他人 CodexWeb`,
        403,
      );
      return { workflow, grant, sessionUrl: ov.session_url || '', targetLabel: `监管 Agent ${ov.overseer_member_id}` };
    }
    ensure(false, 'BAD_REQUEST', '请指定 branch_key 或 overseer_id', 400);
  });
  return issueDelegatedCodexWebLaunch(actor, resolved.grant, resolved.sessionUrl);
}

export async function deleteWorkflow(actor, workflowId) {
  await ensureTuningSchema();
  const cleanupTargets = [];
  const res = await transaction(async cx => {
    const workflow = await requireWorkflowAccess(cx, actor, workflowId, { write: true, lock: true });
    ensure(workflow._permissions?.can_delete_workflow, 'FORBIDDEN', '仅管理员或任务创建人 (Lead) 可删除 A2A 协作任务', 403);
    // F03 & I02 & K02: NEVER bypass quarantine verification, active stop confirmation, or running/stale external jobs by deleting the workflow!
    const qLeases = await getQuarantinedLeases(cx, workflowId);
    const stoppingLeases = await many(`SELECT * FROM tuning_leases WHERE workflow_id=$1 AND state='stopping'`, [workflowId], cx);
    const qBranches = await many(`SELECT branch_key FROM tuning_branches WHERE workflow_id=$1 AND status='quarantined'`, [workflowId], cx);
    const allDelBranches = await many(`SELECT * FROM tuning_branches WHERE workflow_id=$1`, [workflowId], cx);
    const liveExtBranches = allDelBranches.filter(b => {
      const st = inspectExternalJobState(b);
      return st.active || st.stale;
    });
    ensure(
      qLeases.length === 0 && stoppingLeases.length === 0 && qBranches.length === 0 && liveExtBranches.length === 0,
      liveExtBranches.length > 0 ? 'EXTERNAL_JOB_ACTIVE' : 'QUARANTINED_LEASES_EXIST',
      liveExtBranches.length > 0
        ? `工作流尚有未确认停止的外部实验作业（分支：${liveExtBranches.map(b => `${b.branch_key}:${inspectExternalJobState(b).job_id}`).join(', ')}），禁止通过删除工作流绕过停机确认与放卡核查`
        : stoppingLeases.length > 0
          ? `工作流尚有 ${stoppingLeases.length} 张卡位处于停止确认中 (stopping)，请待执行器确认停机或完成核对放卡后再删除`
          : `工作流存在未核对放卡的隔离分支/冻结卡位（${qLeases.length} 卡冻结，分支：${[...new Set([...qLeases.map(l => l.branch_key), ...qBranches.map(b => b.branch_key)])].join(', ')}），禁止直接删除工作流绕过核查；请先进入工作台执行「核对放卡」后再删除`,
      409,
    );
    const delGrants = await many(`SELECT * FROM tuning_codexweb_grants WHERE workflow_id=$1`, [workflowId], cx).catch(() => []);
    const grantById = new Map(delGrants.map(g => [String(g.id), g]));
    for (const br of allDelBranches) {
      const sp = br.runtime_context_json?.compute_env?.dir
        ? String(br.runtime_context_json.compute_env.dir).replace(new RegExp(`/${COMPUTE_ENV_DIR_NAME}$`), '')
        : (br.runtime_context_json?.session_project_path || br.project_path);
      if (sp) {
        cleanupTargets.push({
          ownerId: br.target_agent_owner_id || workflow.created_by,
          agentId: br.target_agent_id || workflow.target_agent_id,
          grant: br.codexweb_grant_id ? grantById.get(String(br.codexweb_grant_id)) || null : null,
          sessionProjectPath: sp,
        });
      }
    }
    await cx.query(`UPDATE tuning_leases SET state='released', updated_at=now() WHERE workflow_id=$1 AND state='active'`, [workflowId]);
    await cx.query(`DELETE FROM tuning_workflows WHERE id=$1`, [workflowId]);
    await cx.query(`UPDATE tasks SET status='cancelled', version=version+1, updated_at=now() WHERE id=$1`, [workflow.task_id]);
    // A13 Q13: Clean up / archive notifications pointing to the deleted workflow so colleagues don't click dead links!
    await cx.query(
      `UPDATE notifications
       SET read_at = COALESCE(read_at, now()),
           payload = COALESCE(payload, '{}'::jsonb) || '{"archived":true,"workflow_deleted":true,"url":"/agents"}'::jsonb
       WHERE task_id=$1`,
      [workflow.task_id],
    );
    return { ok: true, deleted_workflow_id: workflowId, task_number: workflow.task_number };
  });
  for (const item of cleanupTargets) {
    try {
      const target = item.grant
        ? await resolveAuthorizedCodexWebTarget(item.grant)
        : await resolveCodexWebTarget({ id: item.ownerId }, item.agentId || 'managed-default');
      await revokeComputeEnvFromCodexWeb(target, item.sessionProjectPath);
    } catch { /* best-effort cleanup */ }
  }
  return res;
}

/**
 * Provision `.am-compute/` (candidate pool credentials + zero-leak `am-ssh.mjs` helper) for a single
 * branch (or all active non-pending branches when `branchKey` is omitted).
 * Enforces AgentMesh's native `resource_credential_policy_groups` authorization for both workflow owner
 * and branch executor, and NEVER returns plaintext secrets.
 */
export async function syncBranchComputeEnv(actor, workflowId, branchKey = null, { force = false } = {}) {
  await ensureTuningSchema();
  const prep = await transaction(async cx => {
    const workflow = await requireWorkflowAccess(cx, actor, workflowId, { write: true });
    const perms = workflow._permissions;
    if (branchKey) {
      ensure(
        perms?.can_manage_workflow || perms?.editable_branch_keys?.includes(String(branchKey)),
        'FORBIDDEN',
        perms?.access_role === 'overseer'
          ? '独立监管者禁止同步分支算力凭据'
          : `仅管理员、任务创建人或分支 ${branchKey} 的归属成员可同步此分支算力凭据`,
        403,
      );
    } else {
      ensure(perms?.can_manage_workflow, 'FORBIDDEN', '仅管理员或任务创建人 (Lead) 可批量同步全部分支算力凭据', 403);
    }
    const brRows = branchKey
      ? await many(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [workflowId, branchKey], cx)
      : await many(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND status NOT IN ('cancelled','completed') AND delegation_status <> 'pending_acceptance' ORDER BY branch_key`, [workflowId], cx);
    ensure(!branchKey || brRows.length > 0, 'NOT_FOUND', `未找到分支 ${branchKey}`, 404);
    const grants = await many(`SELECT * FROM tuning_codexweb_grants WHERE workflow_id=$1 AND status='active'`, [workflowId], cx);
    const grantById = new Map(grants.map(g => [String(g.id), g]));
    const poolByMember = new Map();
    const jobs = [];
    for (const b of brRows) {
      const execMemberId = b.assignee_member_id || workflow.created_by;
      if (!poolByMember.has(execMemberId)) {
        poolByMember.set(execMemberId, await resolveAuthorizedWorkflowComputePool(cx, workflow, execMemberId));
      }
      jobs.push({
        branch: b,
        execMemberId,
        grant: b.codexweb_grant_id ? (grantById.get(String(b.codexweb_grant_id)) || null) : null,
        pool: poolByMember.get(execMemberId),
      });
    }
    return { workflow, jobs };
  });

  const results = [];
  for (const job of prep.jobs) {
    const { branch: b, grant, pool } = job;
    const sessionPath = b.runtime_context_json?.session_project_path || b.project_path;
    const prevEnv = b.runtime_context_json?.compute_env || null;
    if (!force && pool.allowed && !pool.empty && prevEnv?.ok && prevEnv?.digest === pool.digest && prevEnv?.dir === `${String(sessionPath || '').replace(/^\/+|\/+$/g, '')}/${COMPUTE_ENV_DIR_NAME}`) {
      results.push({
        branch_key: b.branch_key,
        ok: true,
        cached: true,
        dir: prevEnv.dir,
        helper: `${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs`,
        resources_count: pool.resources_count,
        auth_ready_count: pool.auth_ready_count,
        resources: pool.safe_manifest,
      });
      continue;
    }
    let report;
    if (pool.empty) {
      report = { ok: true, skipped: true, reason: 'no_candidate_resources', resources_count: 0, auth_ready_count: 0 };
    } else if (!pool.allowed) {
      report = { ok: false, denied: true, error: pool.reason, resources_count: 0, auth_ready_count: 0 };
    } else {
      try {
        const target = grant
          ? await resolveAuthorizedCodexWebTarget(grant)
          : await resolveCodexWebTarget({ id: b.target_agent_owner_id || prep.workflow.created_by }, b.target_agent_id || prep.workflow.target_agent_id || 'managed-default');
        report = await provisionComputeEnvToCodexWeb(target, sessionPath, pool, {
          workflowId: prep.workflow.id,
          taskNumber: prep.workflow.task_number,
          branchKey: b.branch_key,
        });
      } catch (err) {
        report = { ok: false, error: err instanceof Error ? err.message : String(err), resources_count: pool.resources_count, auth_ready_count: pool.auth_ready_count };
      }
    }
    await transaction(async cx => {
      const cur = await one(`SELECT id, runtime_context_json FROM tuning_branches WHERE id=$1 FOR UPDATE`, [b.id], cx);
      if (!cur) return;
      const nextRt = {
        ...(cur.runtime_context_json || {}),
        compute_env: {
          ok: Boolean(report.ok),
          denied: Boolean(report.denied),
          dir: report.dir || `${String(sessionPath || '').replace(/^\/+|\/+$/g, '')}/${COMPUTE_ENV_DIR_NAME}`,
          helper: `${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs`,
          resources_count: Number(report.resources_count || 0),
          auth_ready_count: Number(report.auth_ready_count || 0),
          digest: report.digest || pool.digest || '',
          provisioned_at: report.provisioned_at || new Date().toISOString(),
          ...(report.error ? { error: String(report.error).slice(0, 300) } : {}),
        },
      };
      await cx.query(`UPDATE tuning_branches SET runtime_context_json=$2, updated_at=now() WHERE id=$1`, [b.id, JSON.stringify(nextRt)]);
    }).catch(() => {});
    results.push({
      branch_key: b.branch_key,
      ok: Boolean(report.ok),
      denied: Boolean(report.denied),
      skipped: Boolean(report.skipped),
      dir: report.dir || null,
      helper: `${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs`,
      usage: {
        list: `node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs --list`,
        exec: `node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs <label> -- "<command>"`,
        upload: `node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs <label> --upload <local> <remote>`,
        download: `node ${COMPUTE_ENV_DIR_NAME}/am-ssh.mjs <label> --download <remote> <local>`,
      },
      resources_count: Number(report.resources_count || 0),
      auth_ready_count: Number(report.auth_ready_count || 0),
      resources: pool.safe_manifest,
      ...(report.error ? { error: report.error } : {}),
    });
  }
  return {
    workflow_id: prep.workflow.id,
    task_number: prep.workflow.task_number,
    results,
  };
}

export async function syncComputeEnvFromMcp(actor, workflowId, rawInput = {}) {
  const bKey = rawInput?.branch_key ? String(rawInput.branch_key).trim() : null;
  const force = rawInput?.force === true;
  return syncBranchComputeEnv(actor, workflowId, bKey, { force });
}

async function runOwnerAmBootstrap(actor, targetAgentId, workflow, branches) {
  const grouped = new Map();
  for (const b of branches || []) {
    if (b.delegation_status === 'pending_acceptance' || b.delegation_status === 'accepted') continue;
    if (!isAmCategoryPath(b.project_path)) continue;
    const effAgentId = b.target_agent_id || targetAgentId || 'managed-default';
    const effOwnerId = b.target_agent_owner_id || actor?.id || workflow.created_by;
    const taskSub = b.runtime_context_json?.task_subdir || sanitizeTaskSubdirName(workflow.task_number, workflow.title);
    const key = `${effAgentId}::${effOwnerId}::${b.project_path}::${taskSub}`;
    const cur = grouped.get(key) || {
      agentId: effAgentId,
      ownerId: effOwnerId,
      projectPath: b.project_path,
      projectName: b.project_path.split('/').pop() || b.project_path,
      taskSubdir: taskSub,
      skills: new Set(),
      branchIds: [],
      branchKeys: [],
    };
    const sks = Array.isArray(b.skills_json) && b.skills_json.length ? b.skills_json : [b.skill_ref];
    for (const s of sks) if (s) cur.skills.add(String(s));
    cur.branchIds.push(b.id);
    cur.branchKeys.push(b.branch_key);
    grouped.set(key, cur);
  }
  const customTemplates = await many(`SELECT project_path, agents_md_text FROM tuning_task_templates`).catch(() => []);
  const tplAgentsByPath = new Map(customTemplates.map(t => [String(t.project_path || ''), String(t.agents_md_text || '')]));
  const reports = [];
  for (const grp of grouped.values()) {
    const bootActor = String(grp.ownerId) === String(actor?.id || '') ? actor : { id: grp.ownerId, role: 'member' };
    const rep = await bootstrapCodexWebForActor(bootActor, grp.agentId || 'managed-default', {
      projectPath: grp.projectPath,
      projectName: grp.projectName,
      taskSubdir: grp.taskSubdir,
      requiredSkills: [...grp.skills],
      overwriteOutdated: true,
      agentsMdText: tplAgentsByPath.get(grp.projectPath) || '',
    }).catch(err => ({
      ok: false,
      mode: 'owner_bootstrap_deferred',
      project_path: grp.projectPath,
      task_subdir: grp.taskSubdir,
      task_subdir_path: grp.taskSubdir ? `${grp.projectPath}/${grp.taskSubdir}` : null,
      error: err instanceof Error ? err.message : String(err),
    }));
    reports.push(rep);
    if (rep && rep.project_path) {
      await transaction(async cx => {
        for (const bid of grp.branchIds) {
          const bRow = await one(`SELECT id, runtime_context_json FROM tuning_branches WHERE id=$1 FOR UPDATE`, [bid], cx);
          if (!bRow) continue;
          const nextRt = {
            ...(bRow.runtime_context_json || {}),
            session_project_path: rep.task_subdir_path || bRow.runtime_context_json?.session_project_path || grp.projectPath,
            task_subdir: rep.task_subdir || grp.taskSubdir || null,
            bootstrap: rep,
          };
          await cx.query(`UPDATE tuning_branches SET runtime_context_json=$2, updated_at=now() WHERE id=$1`, [bid, JSON.stringify(nextRt)]);
        }
        await emitTuningEvent(
          cx,
          workflow,
          actor.id,
          grp.branchKeys[0] || null,
          'codexweb_bootstrap_synced',
          `已自动${rep.project_action === 'created' ? '新建' : '复用'}统一大类 Project「${grp.projectPath}」并${rep.task_subdir_action === 'created' ? '新建' : '复用'}任务子目录「${grp.taskSubdir}」（新装 ${(rep.skills_installed || []).length} / 覆盖升级 ${(rep.skills_overwritten || []).length} / 已最新 ${(rep.skills_up_to_date || []).length}）`,
          {
            owner_bootstrap: true,
            project_path: grp.projectPath,
            project_action: rep.project_action || null,
            task_subdir: grp.taskSubdir,
            task_subdir_path: rep.task_subdir_path || `${grp.projectPath}/${grp.taskSubdir}`,
            task_subdir_action: rep.task_subdir_action || null,
            branches: grp.branchKeys,
            mode: rep.mode,
            skills_installed: rep.skills_installed || [],
            skills_overwritten: rep.skills_overwritten || [],
            skills_up_to_date: rep.skills_up_to_date || [],
          },
        );
      }).catch(() => {});
    }
  }
  // Automatically provision candidate compute pool credentials (`.am-compute/am-ssh.mjs`) for owner branches!
  if (Array.isArray(workflow?.candidate_resources_json) && workflow.candidate_resources_json.length > 0) {
    for (const b of branches || []) {
      if (b.delegation_status === 'pending_acceptance' || b.delegation_status === 'accepted') continue;
      await syncBranchComputeEnv(actor, workflow.id, b.branch_key).catch(() => {});
    }
  }
  return reports;
}

async function forwardArbitratedFindingToBranchTx(cx, workflow, actorId, finding, targetBranchKey, instruction, leadReason = '', { autonomous = false } = {}) {
  const bKey = String(targetBranchKey || '').trim();
  ensure(bKey && bKey !== 'lead', 'INVALID_TARGET_BRANCH', '主控裁决转发的目标必须是具体执行子任务（不能转发给主控自己）', 400);
  const targetBr = await one(
    `SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2 FOR UPDATE`,
    [workflow.id, bKey],
    cx,
  );
  ensure(targetBr, 'NOT_FOUND', `主控裁决转发的目标分支 ${bKey} 不存在`, 404);
  ensure(targetBr.role !== 'master', 'INVALID_TARGET_BRANCH', '不能将监管发现转发给主控角色分支', 400);
  ensure(
    ['running', 'idle'].includes(targetBr.status)
      && !(targetBr.track === 'track_formal' && !targetBr.design_ready)
      && targetBr.runtime_context_json?.never_started !== true,
    'BRANCH_NOT_EXECUTABLE',
    `分支 ${bKey} 当前状态为 ${targetBr.status}${targetBr.track === 'track_formal' && !targetBr.design_ready ? '（尚未通过 DESIGN_READY）' : ''}，暂不可接收主控裁决转发任务`,
    409,
  );
  const cleanInst = String(instruction || '').trim().slice(0, 1200);
  ensure(cleanInst.length >= 4, 'INSTRUCTION_REQUIRED', '主控裁决转发给子任务时请填写至少 4 字的明确整改指令', 400);
  const cleanReason = String(leadReason || '').trim().slice(0, 500);

  const leadNote = `[主控 lead 裁决转发 → ${bKey}${targetBr.assignee_member_id ? ` (@${targetBr.assignee_member_id})` : ''}] ${cleanInst}${cleanReason ? `｜裁决依据：${cleanReason}` : ''}`.slice(0, 1200);
  const fUpd = await one(
    `UPDATE tuning_oversight_findings
     SET lead_response=$2, responded_by=$3, responded_at=now(), updated_at=now()
     WHERE id=$1 RETURNING *`,
    [finding.id, leadNote, actorId],
    cx,
  );

  const forwardPrompt = [
    `【主控 lead 裁决下发 · 监管整改任务 · TASK-${workflow.task_number}】`,
    `独立监管 (@${finding.overseer_member_id}) 提交了 [${finding.severity.toUpperCase()}] 发现「${finding.title}」（发现编号：${finding.id}）。`,
    `主控协调节点 (lead · @${actorId}) 已完成统一裁决，授权并要求你（分支 \`${bKey}\`${targetBr.assignee_member_id ? ` · 受托同事 @${targetBr.assignee_member_id}` : ''}）按以下方向执行整改（防决策互踩，请严格以主控裁决指令为准）：`,
    `【主控裁决指令】${cleanInst}`,
    cleanReason ? `【主控裁决依据】${cleanReason}` : '',
    `【原监管质疑摘要】${String(finding.critique || '').slice(0, 460)}`,
    finding.recommended_action ? `【监管参考建议】${String(finding.recommended_action).slice(0, 260)}` : '',
    '',
    '请在完成实质核查、复算或整改后，在回复末尾附带以下 JSON 块，系统将自动同步结果给主控 lead 并唤起独立监管 Agent 复核闭环（切勿仅回复“已收到”）：',
    '```am-rectification',
    JSON.stringify({
      finding_id: finding.id,
      status: 'rectified',
      response: '具体整改动作、实测数据或反驳依据',
      evidence_ref: '相关证据路径或实验标识',
    }),
    '```',
  ].filter(Boolean).join('\n');

  const dedupeHash = createHash('sha256')
    .update(`${finding.id}:${bKey}:${Date.now()}:${randomUUID().slice(0, 8)}`)
    .digest('hex')
    .slice(0, 12);
  const disp = await enqueueDispatch(cx, workflow, workflow.task_number, targetBr, 'dsh_turn', {
    a2a_lead_arbitrated_rectification: true,
    a2a_oversight_challenge: true,
    arbitrated_by_lead: true,
    lead_actor_id: actorId,
    lead_instruction: cleanInst,
    lead_reason: cleanReason,
    finding_id: finding.id,
    finding_ids: [finding.id],
    overseer_id: finding.overseer_id,
    overseer_member_id: finding.overseer_member_id,
    dsh_prompt: forwardPrompt,
    prompt: forwardPrompt,
    run_label: `主控裁决整改 (${finding.title.slice(0, 22)})`,
    dedupe_suffix: `leadarb-${dedupeHash}`,
  });

  let pushItem = null;
  if (disp && targetBr.codexweb_grant_id) {
    const brGrant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [targetBr.codexweb_grant_id], cx);
    if (brGrant) pushItem = { grant: brGrant, dispatch: disp };
  }
  await emitTuningEvent(
    cx,
    workflow,
    actorId,
    bKey,
    'oversight_lead_arbitrated_forward',
    `${autonomous ? '🤖 ' : ''}主控 lead 已裁决监管发现「${finding.title}」，并正式转发分支「${bKey}」${targetBr.assignee_member_id ? ` (@${targetBr.assignee_member_id})` : ''}执行整改`,
    {
      finding_id: finding.id,
      overseer_id: finding.overseer_id,
      target_branch: bKey,
      assignee_member_id: targetBr.assignee_member_id || null,
      dispatch_id: disp?.id || null,
      autonomous: Boolean(autonomous),
      instruction: cleanInst,
    },
  );
  if (targetBr.assignee_member_id && targetBr.assignee_member_id !== actorId) {
    await notify(cx, workflow.task_id, targetBr.assignee_member_id, 'tuning_lead_arbitration', `tuning:leadarb:${finding.id}:${bKey}:${Date.now()}`, {
      workflow_id: workflow.id,
      task_number: workflow.task_number,
      finding_id: finding.id,
      branch_key: bKey,
      by_member_id: actorId,
      message: `主控 @${actorId} 已裁决 TASK-${workflow.task_number} 的监管发现「${finding.title}」，请分支「${bKey}」按主控指令整改：${cleanInst.slice(0, 120)}`,
      url: `/tuning/${workflow.id}?focus=${encodeURIComponent(bKey)}`,
    });
  }
  return { finding: fUpd, targetBranch: targetBr, dispatch: disp, pushItem };
}

export async function createWorkflow(actor, rawInput) {
  await ensureTuningSchema();
  const input = createWorkflowSchema.parse(rawInput);
  const targetCw = await resolveCodexWebTarget(actor, input.target_agent_id);
  const createdOut = await transaction(async cx => {
    const access = await one(
      `SELECT p.id, p.name, a.rank FROM projects p JOIN (${projectRoles}) a ON a.project_id=p.id WHERE p.id=$2`,
      [actor.id, input.project_id],
      cx,
    );
    ensure(access && actor.role !== 'viewer' && access.rank >= 2, 'FORBIDDEN', '无权在该项目中创建调优工作流', 403);

    const hasNumericTargets = input.objective.ttft_ms != null || input.objective.tpot_ms != null || input.objective.throughput_tps != null;
    const goalPrompt = String(input.objective.goal_prompt || '').trim();
    const acceptance = [
      ...(goalPrompt ? [{ id: randomUUID(), text: `核心目标: ${goalPrompt.slice(0, 260)}` }] : []),
      ...(hasNumericTargets ? [{ id: randomUUID(), text: `量化目标: TTFT<=${input.objective.ttft_ms ?? '-'}ms / TPOT<=${input.objective.tpot_ms ?? '-'}ms / TPS>=${input.objective.throughput_tps ?? '-'}` }] : []),
      { id: randomUUID(), text: `质量/精度门禁: ${input.objective.accuracy_gate}` },
      { id: randomUUID(), text: '独立审核人签收（禁止提交人自审），动态算力结束后自动释放' },
    ];
    const goalText = goalPrompt
      ? (hasNumericTargets
          ? `${goalPrompt.slice(0, 600)}（量化目标: TTFT<=${input.objective.ttft_ms ?? '-'}ms, TPOT<=${input.objective.tpot_ms ?? '-'}ms, TPS>=${input.objective.throughput_tps ?? '-'}）`
          : goalPrompt.slice(0, 800))
      : `模型 ${input.model_name} (${input.framework_name}) 调优目标: TTFT<=${input.objective.ttft_ms ?? '-'}ms, TPOT<=${input.objective.tpot_ms ?? '-'}ms, TPS>=${input.objective.throughput_tps ?? '-'}`;
    const task = await one(
      `INSERT INTO tasks(project_id, title, goal, owner_id, assignee_id, acceptance, constraints, visibility, status, template, sharing_intent)
       VALUES($1,$2,$3,$4,$4,$5,$6,'project','in_progress','benchmark','tuning_workflow') RETURNING *`,
      [input.project_id, input.title, goalText, actor.id, JSON.stringify(acceptance), JSON.stringify(['overlay_only', 'no_hard_token_cap', 'dynamic_shared_compute'])],
      cx,
    );

    const guardrailConfig = {
      hard_token_cutoff: null,
      no_progress_review_rounds: input.no_progress_review_rounds,
      offline_failsafe_multiplier: input.offline_failsafe_multiplier,
    };
    const rawBaseline = input.baseline || {};
    const hasBaselineMetric = rawBaseline.ttft_ms != null || rawBaseline.tpot_ms != null || rawBaseline.throughput_tps != null;
    // F08: Keep hand-entered reference baseline strictly separated from verified experiments!
    const baseline = hasBaselineMetric
      ? { ...rawBaseline, accuracy_ok: null, is_reference_baseline: true, accuracy_note: rawBaseline.accuracy_note || '参考基线（未经实测验证，仅作对比参考）' }
      : {};
    const codexwebOrigin = input.codexweb_origin || targetCw.publicUrl;
    const candidateResources = input.candidate_resources || [];
    const initHistory = [];
    const rawStorageRoot = String(input.remote_storage_root || input.objective.remote_storage_root || '').trim();
    const resolvedStorageRoot = (rawStorageRoot ? rawStorageRoot.replace(/<任务号>/g, String(task.number)) : computeRemoteStorageRoot(task.number, input.title, actor.id)).replace(/\/+$/, '');
    const rawOrchRules = String(input.orchestration_rules || input.objective.orchestration_rules || '').trim();
    const resolvedOrchRules = rawOrchRules
      ? rawOrchRules.replace(/<任务号>/g, String(task.number))
      : buildDefaultOrchestrationRules({
          taskNumber: task.number,
          title: input.title,
          leadMemberId: actor.id,
          remoteStorageRoot: resolvedStorageRoot,
        });
    const isDualAudit = input.workflow_mode === 'dual_audit' || input.objective?.workflow_mode === 'dual_audit';
    const dc = isDualAudit ? dualAuditConfigSchema.parse(input.dual_config || {}) : null;
    if (isDualAudit && dc.audit_mode === 'colleague') {
      ensure(String(dc.audit_member_id || '').trim().length > 0, 'AUDIT_COLLEAGUE_REQUIRED', '双核对抗审计邀请同事模式必须选择一位同事成员账号担任审计方', 400);
      ensure(String(dc.audit_member_id).trim() !== String(actor.id), 'CANNOT_DELEGATE_TO_SELF', '邀请同事担任审计方不能选择自己；如需同账号双核互审请切换为「自己双核互审」模式', 400);
    }
    const initDualLoop = isDualAudit ? {
      enabled: input.objective?.auto_kickoff !== false,
      state: input.objective?.auto_kickoff === false ? 'paused' : 'waiting_dev',
      round: 1,
      max_rounds: dc.max_rounds,
      audit_mode: dc.audit_mode,
      audit_member_id: dc.audit_mode === 'colleague' ? String(dc.audit_member_id).trim() : actor.id,
      audit_prompt: String(dc.audit_prompt || '').trim() || DEFAULT_DUAL_AUDIT_PROMPT,
      fix_prompt: String(dc.fix_prompt || '').trim() || DEFAULT_DUAL_FIX_PROMPT,
      pass_marker: String(dc.pass_marker || '').trim() || '[AUDIT_PASS]',
      blocked_marker: String(dc.blocked_marker || '').trim() || '[AUDIT_BLOCKED]',
      last_dev_hash: '',
      last_audit_hash: '',
      last_relay_at: null,
      last_summary: input.objective?.auto_kickoff === false
        ? `已创建双核对抗审计（当前暂停）· 最大 ${dc.max_rounds} 轮`
        : `第 1/${dc.max_rounds} 轮 · 开发方启动中，完成后自动转交${dc.audit_mode === 'colleague' ? `同事 @${dc.audit_member_id}` : '审计核'}对抗审计`,
      last_error: null,
      history: [],
    } : null;
    const finalObjectiveJson = {
      ...input.objective,
      workflow_mode: isDualAudit ? 'dual_audit' : 'free_collab',
      ...(initDualLoop ? { dual_loop: initDualLoop } : {}),
      remote_storage_root: resolvedStorageRoot,
      orchestration_rules: resolvedOrchRules,
      orchestration_rules_version: 1,
      orchestration_rules_updated_at: new Date().toISOString(),
    };
    const workflow = await one(
      `INSERT INTO tuning_workflows(
         task_id, project_id, title, model_name, framework_name, hardware_profile,
         objective_json, baseline_json, current_best_json, guardrail_config, codexweb_origin,
         target_agent_id, target_agent_name, target_agent_kind, candidate_resources_json, resource_history_json, created_by
       )
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}'::jsonb,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [
        task.id, input.project_id, input.title, input.model_name, input.framework_name,
        input.hardware_profile, JSON.stringify(finalObjectiveJson), JSON.stringify(baseline),
        JSON.stringify(guardrailConfig), codexwebOrigin,
        targetCw.id, targetCw.name, targetCw.kind, JSON.stringify(candidateResources), JSON.stringify(initHistory), actor.id,
      ],
      cx,
    );

    const dualSpecs = isDualAudit ? [
      {
        branch_key: 'dev',
        title: '开发方',
        role: 'framework',
        track: 'track_fast',
        harness: dc.dev_harness || 'agy',
        llm_provider: dc.dev_llm_provider || '',
        llm_model: dc.dev_llm_model || '',
        reasoning_effort: dc.dev_reasoning_effort || '',
        project_path: normalizeSafeProjectPath(dc.dev_project_path || 'projects/AM-双核开发', 'projects/AM-双核开发'),
        skill_ref: (dc.dev_skills && dc.dev_skills[0]) || 'agent-led-inference-tuner',
        skills: Array.isArray(dc.dev_skills) && dc.dev_skills.length ? dc.dev_skills : [],
        agents_preset_mode: 'overlay',
        agents_preset_text: '',
        design_ready: true,
        dies: [],
        allow_split: false,
        max_splits: 1,
        target_agent_id: dc.dev_agent_id || '',
      },
      {
        branch_key: 'audit',
        title: '对抗审计方',
        role: 'verifier',
        track: 'track_fast',
        harness: dc.audit_harness || 'codex',
        llm_provider: dc.audit_llm_provider || '',
        llm_model: dc.audit_llm_model || '',
        reasoning_effort: dc.audit_reasoning_effort || '',
        project_path: normalizeSafeProjectPath(dc.audit_project_path || 'projects/AM-独立监管审计', 'projects/AM-独立监管审计'),
        skill_ref: (dc.audit_skills && dc.audit_skills[0]) || 'agent-led-inference-tuner',
        skills: Array.isArray(dc.audit_skills) && dc.audit_skills.length ? dc.audit_skills : [],
        agents_preset_mode: 'overlay',
        agents_preset_text: '',
        design_ready: true,
        dies: [],
        allow_split: false,
        max_splits: 1,
        delegate_to_member_id: dc.audit_mode === 'colleague' ? String(dc.audit_member_id).trim() : '',
        delegation_mode: 'assign',
        delegation_note: dc.audit_note || '双核对抗审计任务：邀请您担任独立对抗审计方，与开发方交替核验直至通过',
        target_agent_id: dc.audit_mode === 'self' ? (dc.audit_agent_id || '') : '',
      },
    ] : null;
    const specs = dualSpecs || (input.branches?.length ? input.branches : defaultBranches(input.model_name));
    const createdBranches = [];
    const createdDispatches = [];
    const deferredNonAmBranches = [];
    const deferredAmOwnerBranches = [];
    for (const spec of specs) {
      // Only mark 'idle' (ready/bound) until CodexWeb/DSH actually runs an active turn;
      // dispatch_dsh / handoff_resume or CodexWeb live heartbeat flips it to 'running'!
      const initialStatus = spec.role === 'master' || spec.role === 'framework' || spec.track === 'track_fast' || spec.track === 'standalone_op'
        ? 'idle'
        : (spec.design_ready ? 'idle' : 'queued');
      const harness = spec.harness || 'dsh';
      const skills = spec.skills?.length ? spec.skills : [spec.skill_ref || 'agent-led-inference-tuner'];
      const amWs = resolveAmTaskWorkspace({
        baseProjectPath: spec.project_path,
        role: spec.role,
        track: spec.track,
        skills,
        taskNumber: task.number,
        workflowTitle: workflow.title,
      });
      const currentNode = initialStatus === 'idle' && spec.dies.length ? spec.dies[0].server : null;
      if (initialStatus === 'idle' && spec.dies.length) {
        await allocateLeases(cx, workflow.id, spec.branch_key, spec.dies);
        await appendResourceHistory(cx, workflow.id, {
          action: 'borrow',
          branch_key: spec.branch_key,
          server: currentNode,
          dies: spec.dies.map(d => d.die),
          note: '任务启动临时借用共享算力（结束后自动释放）',
        });
      }
      const initSteps = buildSkillStepFlow({ role: spec.role, track: spec.track, skills, design_ready: spec.design_ready, status: initialStatus });
      const initRt = {
        ...defaultRuntimeContext(task.number, {
          ...spec,
          project_path: amWs.project_path,
          session_project_path: amWs.session_project_path,
          task_subdir: amWs.task_subdir,
          current_resource_node: currentNode,
        }),
        ...(initialStatus === 'queued' ? { never_started: true } : { first_started_epoch: 1 }),
      };
      const delToId = String(spec.delegate_to_member_id || '').trim();
      let initDelStatus = 'none';
      let initDelJson = {};
      if (delToId) {
        ensure(spec.role !== 'master' && spec.track !== 'lead', 'CANNOT_DELEGATE_MASTER', '主控协调节点不可转让或委派给同事', 400);
        ensure(delToId !== actor.id, 'CANNOT_DELEGATE_TO_SELF', '不能将子任务委派给自己，请选择其他同事成员账号', 400);
        const targetMem = await one(`SELECT id, name, role, active FROM members WHERE id=$1`, [delToId], cx);
        ensure(targetMem && targetMem.active, 'MEMBER_NOT_FOUND', `未找到有效的同事成员账号：${delToId}`, 404);
        initDelStatus = 'pending_acceptance';
        initDelJson = {
          delegation_id: randomUUID(),
          mode: spec.delegation_mode === 'transfer' ? 'transfer' : 'assign',
          from_member_id: actor.id,
          to_member_id: targetMem.id,
          to_member_name: targetMem.name,
          note: String(spec.delegation_note || '').trim().slice(0, 600),
          requested_at: new Date().toISOString(),
          previous_assignee: null,
        };
      }
      const isMasterSpec = spec.role === 'master' || spec.track === 'lead';
      const allowSplitVal = isMasterSpec ? false : (spec.allow_split !== undefined ? Boolean(spec.allow_split) : true);
      const maxSplitsVal = isMasterSpec ? 1 : Math.min(8, Math.max(1, Number(spec.max_splits || 2)));
      const primaryMemberForPool = delToId || actor.id;
      const { entries: backupEntries, newlyAdded: newBackupInvites } = isMasterSpec
        ? { entries: [], newlyAdded: [] }
        : await normalizeBackupDelegates(cx, actor, primaryMemberForPool, spec.backup_delegates || [], []);
      let brAgentId = null;
      let brAgentName = null;
      let brAgentKind = null;
      let brAgentOwnerId = null;
      const rawSpecAgent = (!delToId && spec.target_agent_id && spec.target_agent_id !== '__inherit__') ? String(spec.target_agent_id).trim() : '';
      if (rawSpecAgent && rawSpecAgent !== String(targetCw.id)) {
        if (rawSpecAgent === 'managed-default' && hasBuiltinDevCodexWeb) {
          brAgentId = 'managed-default';
          brAgentName = '内置托管 CodexWeb（开发预览）';
          brAgentKind = 'managed';
          brAgentOwnerId = actor.id;
        } else {
          const agRow = await one(`SELECT id, owner_id, name, kind, state FROM agents WHERE id::text=$1 AND owner_id=$2`, [rawSpecAgent, actor.id], cx);
          ensure(agRow, 'AGENT_NOT_OWNED', '子任务仅可绑定你自己账户名下托管或添加的 CodexWeb 实例', 403);
          ensure(agRow.state === 'ready', 'AGENT_NOT_READY', `所选 CodexWeb 实例「${agRow.name}」当前状态为 ${agRow.state}，尚未就绪`, 409);
          brAgentId = agRow.id;
          brAgentName = agRow.name;
          brAgentKind = agRow.kind;
          brAgentOwnerId = agRow.owner_id;
        }
      }
      const b = await one(
        `INSERT INTO tuning_branches(
           workflow_id, branch_key, title, role, track, harness, llm_provider, llm_model, reasoning_effort,
           project_path, skill_ref, skills_json,
           agents_preset_mode, agents_preset_text, design_ready, status, dies_json, current_resource_node,
           runtime_context_json, step_flow_json, last_summary, delegation_status, delegation_json,
           allow_split, max_splits, scope_contract, termination_criteria, backup_delegates_json,
           target_agent_id, target_agent_name, target_agent_kind, target_agent_owner_id
         )
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32) RETURNING *`,
        [
          workflow.id, spec.branch_key, spec.title, spec.role, spec.track, harness,
          spec.llm_provider || '', spec.llm_model || '', spec.reasoning_effort || '',
          amWs.project_path, skills[0] || spec.skill_ref, JSON.stringify(skills),
          spec.agents_preset_mode || 'overlay', spec.agents_preset_text || '',
          spec.design_ready, initialStatus, JSON.stringify(spec.dies), currentNode,
          JSON.stringify(initRt), JSON.stringify(initSteps),
          initDelStatus === 'pending_acceptance'
            ? `已向同事 ${initDelJson.to_member_name} (@${initDelJson.to_member_id}) 发出子任务${initDelJson.mode === 'transfer' ? '转让' : '派发'}邀请，待对方接收并授权其 CodexWeb 后接入 A2A 执行`
            : initialStatus === 'queued'
              ? `等待前置 DESIGN_READY 门禁就绪后拉起 (${harness.toUpperCase()}${spec.llm_model ? ` · ${spec.llm_model}` : ''})`
              : `已按 ${harness.toUpperCase()}${spec.llm_model ? ` (${spec.llm_model}${spec.reasoning_effort ? `/${spec.reasoning_effort}` : ''})` : ''} 编排下发至 ${brAgentName || targetCw.name}（${amWs.session_project_path}），等待会话绑定`,
          initDelStatus,
          JSON.stringify(initDelJson),
          allowSplitVal,
          maxSplitsVal,
          String(spec.scope_contract || '').trim().slice(0, 1000),
          String(spec.termination_criteria || '').trim().slice(0, 600),
          JSON.stringify(backupEntries),
          brAgentId,
          brAgentName,
          brAgentKind,
          brAgentOwnerId,
        ],
        cx,
      );
      createdBranches.push(b);
      for (const bk of newBackupInvites) {
        await emitTuningEvent(cx, workflow, actor.id, b.branch_key, 'backup_delegate_invited',
          `已邀请同事 ${bk.member_name} (@${bk.member_id}) 加入子任务 ${b.branch_key} 的备选并行执行池（主控分裂时自动均分负载）`,
          { delegation_id: bk.delegation_id, member_id: bk.member_id, note: bk.note });
        await notify(cx, task.id, bk.member_id, 'tuning_backup_delegate_invite', `tuning:bkdel:${workflow.id}:${b.branch_key}:${bk.delegation_id}`, {
          workflow_id: workflow.id,
          task_number: task.number,
          branch_key: b.branch_key,
          from_member_id: actor.id,
          message: `同事 @${actor.id} 邀请您加入 TASK-${task.number} 子任务「${b.branch_key}」的备选并行委派池（接收后主控动态分裂并行子任务时将自动均分派活给您的 CodexWeb）${bk.note ? `：${bk.note}` : ''}`,
          url: `/tuning/${workflow.id}?focus=${encodeURIComponent(b.branch_key)}`,
        });
      }
      if (initDelStatus === 'pending_acceptance') {
        await emitTuningEvent(cx, workflow, actor.id, b.branch_key, 'branch_delegation_requested',
          `创建工作流时已向同事 ${initDelJson.to_member_name} (@${initDelJson.to_member_id}) 发起子任务${initDelJson.mode === 'transfer' ? '转让' : '派发'}邀请：${b.branch_key}${initDelJson.note ? `（${initDelJson.note}）` : ''}`,
          initDelJson);
        await notify(cx, task.id, initDelJson.to_member_id, 'tuning_delegation_invite', `tuning:del:${workflow.id}:${b.branch_key}:${initDelJson.delegation_id}`, {
          workflow_id: workflow.id,
          task_number: task.number,
          branch_key: b.branch_key,
          from_member_id: actor.id,
          mode: initDelJson.mode,
          message: `同事 @${actor.id} 在新工作流 TASK-${task.number} 中向您${initDelJson.mode === 'transfer' ? '转让' : '派发'}子任务「${b.branch_key}」，请接收并授权您的 CodexWeb 接入 A2A${initDelJson.note ? `：${initDelJson.note}` : ''}`,
          url: `/tuning/${workflow.id}?focus=${encodeURIComponent(b.branch_key)}`,
        });
      } else if (initialStatus === 'idle' && !(isDualAudit && spec.branch_key === 'audit')) {
        if (!amWs.is_am_managed) {
          deferredNonAmBranches.push(b);
        } else {
          deferredAmOwnerBranches.push(b);
        }
      }
    }
    for (const nonAmBr of deferredNonAmBranches) {
      if (isDualAudit && nonAmBr.branch_key === 'dev' && input.objective?.auto_kickoff !== false) {
        const dualKickPrompt = buildDualDevKickoffPrompt({ ...workflow, task_number: task.number }, initDualLoop);
        const disp = await enqueueDispatch(cx, workflow, task.number, nonAmBr, 'dsh_turn', {
          dual_audit_relay: true,
          dual_round: 1,
          dual_direction: 'kickoff_dev',
          dsh_prompt: dualKickPrompt,
          prompt: dualKickPrompt,
          run_label: `双核开发启动 · 第 1/${initDualLoop.max_rounds} 轮`,
          dedupe_suffix: 'dual-kickoff-r1',
        });
        await cx.query(`UPDATE tuning_branches SET status='running', last_summary=$2, updated_at=now() WHERE id=$1`, [nonAmBr.id, `第 1/${initDualLoop.max_rounds} 轮开发已启动`]);
        createdDispatches.push(disp);
      } else {
        const disp = await enqueueDispatch(cx, workflow, task.number, nonAmBr, 'spawn_session', { note: '工作流初始化启动' });
        createdDispatches.push(disp);
      }
    }

    if (Array.isArray(input.overseer_invites) && input.overseer_invites.length) {
      for (const inv of input.overseer_invites) {
        const ovId = String(inv.member_id || '').trim();
        ensure(ovId !== actor.id, 'OVERSEER_MUST_BE_COLLEAGUE', '监管 Agent 必须由其他同事账户接入，不能邀请工作流发起人自己担任监管方', 403);
        const ovMem = await one(`SELECT id, name, role, active FROM members WHERE id=$1`, [ovId], cx);
        ensure(ovMem && ovMem.active, 'MEMBER_NOT_FOUND', `未找到有效的同事监管账号：${ovId}`, 404);
        const scope = String(inv.scope || 'workflow').trim() || 'workflow';
        if (scope === 'workflow') {
          const conflictBr = createdBranches.find(cb => String(cb.delegation_json?.to_member_id || '') === ovId);
          ensure(
            !conflictBr,
            'DUTY_SEPARATION_CONFLICT',
            `同事 @${ovId} 同时为子任务 ${conflictBr?.branch_key} 的受托执行方，不可兼任全工作流独立监管（职责分离冲突）`,
            403,
          );
        } else {
          const scopedBr = createdBranches.find(cb => cb.branch_key === scope);
          ensure(scopedBr, 'NOT_FOUND', `监管范围指定的子任务 ${scope} 不存在`, 404);
          ensure(
            String(scopedBr.delegation_json?.to_member_id || '') !== ovId,
            'DUTY_SEPARATION_CONFLICT',
            `同事 @${ovId} 同时为子任务 ${scope} 的受托执行方，不可自我监管该分支（职责分离冲突）`,
            403,
          );
        }
        const ovRow = await one(
          `INSERT INTO tuning_overseers(id, workflow_id, overseer_member_id, invited_by, scope, status, note)
           VALUES($1,$2,$3,$4,$5,'pending_acceptance',$6) RETURNING *`,
          [randomUUID(), workflow.id, ovMem.id, actor.id, scope, String(inv.note || '').trim().slice(0, 600)],
          cx,
        );
        await emitTuningEvent(cx, workflow, actor.id, scope === 'workflow' ? null : scope, 'oversight_invited',
          `创建工作流时已邀请同事 ${ovMem.name} (@${ovMem.id}) 接入独立监管 Agent（范围：${scope === 'workflow' ? '全工作流' : scope}）`,
          { overseer_id: ovRow.id, overseer_member_id: ovMem.id, scope, note: ovRow.note });
        await notify(cx, task.id, ovMem.id, 'tuning_oversight_invite', `tuning:ov:${workflow.id}:${ovRow.id}`, {
          workflow_id: workflow.id,
          task_number: task.number,
          overseer_id: ovRow.id,
          scope,
          from_member_id: actor.id,
          message: `同事 @${actor.id} 邀请您在 TASK-${task.number} 接入独立监管 Agent（范围：${scope === 'workflow' ? '全工作流' : scope}），负责批判计划、纠偏低效消耗与开展对抗测试`,
          url: `/tuning/${workflow.id}?tab=oversight`,
        });
      }
    }

    if (hasBaselineMetric) {
      // Store reference baseline in comparison table ONLY with accuracy_ok=NULL, stale_for_objective=true, empty evidence_ref so it NEVER promotes to current_best!
      await cx.query(
        `INSERT INTO tuning_experiments(workflow_id, branch_key, run_label, objective_version, ttft_ms, tpot_ms, throughput_tps, accuracy_ok, accuracy_note, stale_for_objective, evidence_ref)
         VALUES($1,'fw-main','初始参考基线（仅对比，未实测验收）',1,$2,$3,$4,NULL,$5,true,'')`,
        [workflow.id, baseline.ttft_ms ?? null, baseline.tpot_ms ?? null, baseline.throughput_tps ?? null, '手工录入参考基线（不参与自动达标与最优评选）'],
      );
    }

    await emitTuningEvent(cx, workflow, actor.id, isDualAudit ? 'dev' : 'lead', 'workflow_created',
      isDualAudit
        ? `启动双核对抗审计任务 TASK-${task.number}: ${workflow.title}（开发方 @${actor.id} ⇄ 审计方 ${dc.audit_mode === 'colleague' ? `@${dc.audit_member_id}` : '同账号异构核'} · 最大 ${initDualLoop.max_rounds} 轮）`
        : `启动调优工作流 TASK-${task.number}: ${workflow.title}`,
      {
        workflow_mode: isDualAudit ? 'dual_audit' : 'free_collab',
        target_agent: { id: targetCw.id, name: targetCw.name, kind: targetCw.kind },
        candidate_resources: candidateResources.map(c => c.node),
        branches: createdBranches.map(b => ({ branch_key: b.branch_key, role: b.role, track: b.track, harness: b.harness, status: b.status })),
        guardrail_config: guardrailConfig,
      });

    return { workflow: { ...workflow, task_number: task.number }, branches: createdBranches, dispatches: createdDispatches, deferredAmOwnerBranches, isDualAudit, initDualLoop, autoKickoff: input.objective?.auto_kickoff !== false };
  });

  // Automatically reuse/create unified AM-<大类> Projects + sync Skills + create TASK-<num>-<title> child subprojects BEFORE spawning sessions (zero race)!
  const ownerBootstrapReports = await runOwnerAmBootstrap(actor, targetCw.id, createdOut.workflow, createdOut.branches).catch(() => []);
  if (createdOut.deferredAmOwnerBranches?.length) {
    const postDisps = await transaction(async cx => {
      const out = [];
      for (const dbBr of createdOut.deferredAmOwnerBranches) {
        const freshBr = await one(`SELECT * FROM tuning_branches WHERE id=$1`, [dbBr.id], cx) || dbBr;
        if (createdOut.isDualAudit && freshBr.branch_key === 'dev' && createdOut.autoKickoff) {
          const dualKickPrompt = buildDualDevKickoffPrompt(createdOut.workflow, createdOut.initDualLoop);
          const disp = await enqueueDispatch(cx, createdOut.workflow, createdOut.workflow.task_number, freshBr, 'dsh_turn', {
            dual_audit_relay: true,
            dual_round: 1,
            dual_direction: 'kickoff_dev',
            dsh_prompt: dualKickPrompt,
            prompt: dualKickPrompt,
            run_label: `双核开发启动 · 第 1/${createdOut.initDualLoop.max_rounds} 轮`,
            dedupe_suffix: 'dual-kickoff-r1',
          });
          await cx.query(`UPDATE tuning_branches SET status='running', last_summary=$2, updated_at=now() WHERE id=$1`, [freshBr.id, `第 1/${createdOut.initDualLoop.max_rounds} 轮开发已启动`]);
          if (disp) out.push(disp);
        } else {
          const disp = await enqueueDispatch(cx, createdOut.workflow, createdOut.workflow.task_number, freshBr, 'spawn_session', { note: '工作流初始化启动' });
          if (disp) out.push(disp);
        }
      }
      return out;
    });
    createdOut.dispatches.push(...postDisps);
  }

  // For directly reachable External CodexWeb instances, also push dispatches immediately via HTTPS API!
  if (targetCw.kind === 'external' && createdOut.dispatches.length) {
    for (const d of createdOut.dispatches) {
      const pushed = await pushExternalCodexWebDispatch(actor, targetCw.id, d.payload_json).catch(() => ({ pushed: false }));
      if (pushed.pushed && pushed.session_id) {
        await runnerAckDispatch(actor, d.id, {
          ok: true,
          ack_epoch: Number(d.epoch || 1),
          session_id: pushed.session_id,
          session_url: pushed.session_url,
          summary: `外部 CodexWeb (${targetCw.name}) 已通过 ${pushed.mode} 直连创建会话`,
        }).catch(() => {});
      }
    }
  }
  return { workflow: createdOut.workflow, branches: createdOut.branches, owner_bootstrap: ownerBootstrapReports };
}

export async function dispatchBranchFromMcp(actor, workflowId, rawInput) {
  await ensureTuningSchema();
  const branchKey = String(rawInput?.branch_key || '').trim();
  const prompt = String(rawInput?.prompt || '').trim();
  ensure(branchKey.length >= 1, 'INVALID_INPUT', '请指定目标子任务 branch_key', 400);
  ensure(prompt.length >= 2, 'PROMPT_REQUIRED', '请提供清晰的子任务执行指令 prompt', 400);
  const meta = await transaction(async cx => {
    const wf = await requireWorkflowAccess(cx, actor, workflowId, { write: true });
    await assertControlActionPermissionTx(cx, actor, wf, 'dispatch_dsh', { branch_key: branchKey });
    return one(
      `SELECT w.objective_version, b.epoch, b.delegation_status, b.delegation_json, b.status
       FROM tuning_workflows w
       JOIN tuning_branches b ON b.workflow_id = w.id
       WHERE w.id=$1 AND b.branch_key=$2`,
      [workflowId, branchKey],
      cx,
    );
  });
  ensure(meta, 'NOT_FOUND', `未找到工作流或子任务分支 ${branchKey}`, 404);
  ensure(
    meta.delegation_status !== 'pending_acceptance',
    'DELEGATION_PENDING',
    `子任务 ${branchKey} 已委派给同事 @${meta.delegation_json?.to_member_id || '同事'} 待接收，请等待对方接收（接收后系统将自动通知主控）再派活，禁止主控抢活`,
    409,
  );
  return executeControlAction(actor, workflowId, {
    action: 'dispatch_dsh',
    branch_key: branchKey,
    prompt,
    run_label: rawInput?.run_label ? String(rawInput.run_label).slice(0, 140) : `主控 A2A 派活 · ${branchKey}`,
    expected_objective_version: Number(meta.objective_version || 1),
    expected_branch_epoch: Number(meta.epoch || 1),
    ...(rawInput?.silence_pulse_stage != null ? { silence_pulse_stage: Number(rawInput.silence_pulse_stage) } : {}),
  });
}

export async function splitBranchFromMcp(actor, workflowId, rawInput) {
  await ensureTuningSchema();
  return executeControlAction(actor, workflowId, {
    action: 'split_branch',
    parent_branch_key: rawInput?.parent_branch_key,
    shards: rawInput?.shards,
  });
}

export async function terminateBranchFromMcp(actor, workflowId, rawInput) {
  await ensureTuningSchema();
  return executeControlAction(actor, workflowId, {
    action: 'terminate_branch',
    branch_key: rawInput?.branch_key,
    outcome: rawInput?.outcome || 'unspecified',
    reason: rawInput?.reason || '主控裁决终止',
  });
}

async function autoCloseBranchNonBlockerFindingsTx(cx, workflow, branchKey, actorId, reasonText) {
  if (!branchKey || branchKey === 'lead' || branchKey === 'workflow') return [];
  const closed = await many(
    `UPDATE tuning_oversight_findings
     SET status='resolved',
         resolved_mode='branch_closed_auto',
         resolution_note=$3,
         resolved_by=$4,
         resolved_at=now(),
         updated_at=now()
     WHERE workflow_id=$1
       AND target_scope=$2
       AND severity IN ('warning', 'advice')
       AND status IN ('open', 'acknowledged')
     RETURNING id, severity, title`,
    [workflow.id, branchKey, String(reasonText || '目标分支已收束完结，遗留非阻断监管提醒自动归档').slice(0, 600), actorId || workflow.created_by || 'system'],
    cx,
  );
  if (closed.length) {
    await emitTuningEvent(cx, workflow, actorId || workflow.created_by || 'system', branchKey, 'oversight_finding_resolved',
      `分支 ${branchKey} 已收束，自动归档 ${closed.length} 条非阻断监管提醒`,
      { auto_closed_ids: closed.map(x => x.id), reason: reasonText });
  }
  return closed;
}

export async function respondOversightFromMcp(actor, workflowId, rawInput) {
  await ensureTuningSchema();
  const rawFindingRef = String(rawInput?.finding_id || '').trim();
  ensure(rawFindingRef.length >= 6, 'INVALID_FINDING_ID', '请提供有效的监管发现 ID（完整 UUID 或至少 6 位前缀）', 400);
  const decision = String(rawInput?.decision || 'accept').trim();
  const response = String(rawInput?.response || rawInput?.lead_response || '').trim().slice(0, 1200);
  ensure(response.length >= 4, 'RESPONSE_REQUIRED', '请填写至少 4 字的处置或裁决说明', 400);

  // Enforce workflow-level management permission BEFORE probing finding IDs
  const matches = await transaction(async cx => {
    const wf = await requireWorkflowAccess(cx, actor, workflowId, { write: true });
    ensure(wf._permissions?.can_manage_workflow, 'FORBIDDEN', '仅管理员或任务创建人 (Lead) 可回应或裁决监管发现', 403);
    return many(
      `SELECT * FROM tuning_oversight_findings WHERE workflow_id=$1 AND (id::text = $2 OR id::text LIKE $3) ORDER BY created_at DESC LIMIT 3`,
      [workflowId, rawFindingRef, `${rawFindingRef.replace(/[%_]/g, '')}%`],
      cx,
    );
  });
  ensure(matches.length > 0, 'NOT_FOUND', `未在当前工作流中找到监管发现 ${rawFindingRef}`, 404);
  ensure(matches.length === 1, 'AMBIGUOUS_FINDING_ID', `监管发现 ID 前缀 ${rawFindingRef} 匹配到多条记录，请提供更长 ID`, 409);
  const target = matches[0];

  if (decision === 'forward_to_branch') {
    return executeControlAction(actor, workflowId, {
      action: 'arbitrate_oversight_finding',
      finding_id: target.id,
      decision: 'forward_to_branch',
      target_branch_key: rawInput?.target_branch_key || (target.target_scope !== 'workflow' ? target.target_scope : undefined),
      instruction: response,
      response,
    });
  }

  // Blocker findings MUST NEVER be self-closed by lead; route through standard response + automatic overseer re-verification!
  if (target.severity === 'blocker') {
    return executeControlAction(actor, workflowId, {
      action: 'respond_oversight_finding',
      finding_id: target.id,
      response,
    });
  }

  // Non-blocker (`warning` / `advice`): lead can directly record acceptance or justified dismissal and close cleanly via MCP!
  return executeControlAction(actor, workflowId, {
    action: 'lead_close_non_blocker_finding',
    finding_id: target.id,
    decision: decision === 'dismiss' ? 'dismiss' : 'accept',
    response,
  });
}

export async function executeControlAction(actor, workflowId, rawInput) {
  const action = String(rawInput?.action || '');
  const txResult = await transaction(async cx => {
    const workflow = await requireWorkflowAccess(cx, actor, workflowId, { write: true, lock: true });
    await assertControlActionPermissionTx(cx, actor, workflow, action, rawInput);
    const getBranch = async (branchKey) => {
      const b = await one('SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2 FOR UPDATE', [workflowId, branchKey], cx);
      ensure(b, 'NOT_FOUND', `未找到分支 ${branchKey}`, 404);
      return b;
    };

    const resolveBranchAgentChangeTx = async (b, rawTargetAgentId) => {
      const prevEffId = String(b.target_agent_id || workflow.target_agent_id || 'managed-default');
      const prevEffName = String(b.target_agent_name || workflow.target_agent_name || '默认');
      const prevOrigin = String(workflow.codexweb_origin || process.env.HUB_CODEXWEB_URL || (hasBuiltinDevCodexWeb ? 'https://172.16.111.100:18788' : '')).replace(/\/+$/, '');
      if (rawTargetAgentId === undefined) {
        return {
          changed: false,
          dbAgentId: b.target_agent_id || null,
          dbAgentName: b.target_agent_name || null,
          dbAgentKind: b.target_agent_kind || null,
          dbAgentOwnerId: b.target_agent_owner_id || null,
          prevEffId,
          prevEffName,
          nextEffId: prevEffId,
          nextEffName: prevEffName,
          nextEffKind: b.target_agent_kind || workflow.target_agent_kind || 'managed',
          publicOrigin: prevOrigin,
          updatedGrant: null,
        };
      }
      const reqStr = rawTargetAgentId == null ? '' : String(rawTargetAgentId).trim();
      const wantsInherit = reqStr === '' || reqStr === '__inherit__';
      const isDelegated = b.delegation_status === 'accepted' && Boolean(b.assignee_member_id);

      if (isDelegated) {
        if (wantsInherit || reqStr === String(b.target_agent_id || '')) {
          return {
            changed: false,
            dbAgentId: b.target_agent_id || null,
            dbAgentName: b.target_agent_name || null,
            dbAgentKind: b.target_agent_kind || null,
            dbAgentOwnerId: b.target_agent_owner_id || null,
            prevEffId,
            prevEffName,
            nextEffId: prevEffId,
            nextEffName: prevEffName,
            nextEffKind: b.target_agent_kind || workflow.target_agent_kind || 'managed',
            publicOrigin: prevOrigin,
            updatedGrant: null,
          };
        }
        ensure(
          String(actor.id) === String(b.assignee_member_id),
          'DELEGATED_BRANCH_AGENT_LOCKED',
          `该子任务当前由同事 @${b.assignee_member_id} 授权的 CodexWeb 执行；若需改由你自己的 CodexWeb 接管，请先点击「撤销授权并交回」`,
          409,
        );
        let nextAg;
        if (reqStr === 'managed-default' && hasBuiltinDevCodexWeb) {
          nextAg = { id: 'managed-default', name: '内置托管 CodexWeb（开发预览）', kind: 'managed', owner_id: actor.id, external_url: null };
        } else {
          nextAg = await one(`SELECT id, owner_id, name, kind, state, external_url FROM agents WHERE id::text=$1 AND owner_id=$2`, [reqStr, actor.id], cx);
          ensure(nextAg, 'AGENT_NOT_OWNED', '只能切换为你自己名下托管或添加的 CodexWeb 实例', 403);
          ensure(nextAg.state === 'ready', 'AGENT_NOT_READY', `所选 CodexWeb 实例「${nextAg.name}」当前状态为 ${nextAg.state}，尚未就绪`, 409);
        }
        let updatedGrant = null;
        if (b.codexweb_grant_id) {
          const authMode = nextAg.kind === 'managed' ? 'managed_sso_proxy' : 'external_api_key';
          updatedGrant = await one(
            `UPDATE tuning_codexweb_grants
             SET agent_id=$2, agent_name=$3, agent_kind=$4, auth_mode=$5, auth_verified=false
             WHERE id=$1 AND status='active' RETURNING *`,
            [b.codexweb_grant_id, nextAg.id, nextAg.name, nextAg.kind, authMode],
            cx,
          );
        }
        const nextOrigin = (nextAg.external_url || prevOrigin).replace(/\/+$/, '');
        return {
          changed: String(nextAg.id) !== prevEffId,
          dbAgentId: nextAg.id,
          dbAgentName: nextAg.name,
          dbAgentKind: nextAg.kind,
          dbAgentOwnerId: actor.id,
          prevEffId,
          prevEffName,
          nextEffId: String(nextAg.id),
          nextEffName: nextAg.name,
          nextEffKind: nextAg.kind || 'external',
          publicOrigin: nextOrigin,
          updatedGrant,
        };
      }

      if (wantsInherit || (reqStr === String(workflow.target_agent_id || 'managed-default'))) {
        const nextEffId = String(workflow.target_agent_id || 'managed-default');
        const nextEffName = String(workflow.target_agent_name || '默认');
        return {
          changed: nextEffId !== prevEffId,
          dbAgentId: null,
          dbAgentName: null,
          dbAgentKind: null,
          dbAgentOwnerId: null,
          prevEffId,
          prevEffName,
          nextEffId,
          nextEffName,
          nextEffKind: workflow.target_agent_kind || 'managed',
          publicOrigin: prevOrigin,
          updatedGrant: null,
        };
      }

      let nextAg;
      if (reqStr === 'managed-default' && hasBuiltinDevCodexWeb) {
        nextAg = { id: 'managed-default', name: '内置托管 CodexWeb（开发预览）', kind: 'managed', owner_id: actor.id, external_url: null };
      } else {
        nextAg = await one(`SELECT id, owner_id, name, kind, state, external_url FROM agents WHERE id::text=$1 AND owner_id=$2`, [reqStr, actor.id], cx);
        if (!nextAg && String(workflow.created_by || '') && String(workflow.created_by) !== String(actor.id)) {
          nextAg = await one(`SELECT id, owner_id, name, kind, state, external_url FROM agents WHERE id::text=$1 AND owner_id=$2`, [reqStr, workflow.created_by], cx);
        }
        ensure(nextAg, 'AGENT_NOT_OWNED', '只能选择你名下已托管或已添加的 CodexWeb 实例', 403);
        ensure(nextAg.state === 'ready', 'AGENT_NOT_READY', `所选 CodexWeb 实例「${nextAg.name}」当前状态为 ${nextAg.state}，尚未就绪`, 409);
      }
      const nextOrigin = (nextAg.external_url || prevOrigin).replace(/\/+$/, '');
      return {
        changed: String(nextAg.id) !== prevEffId,
        dbAgentId: nextAg.id,
        dbAgentName: nextAg.name,
        dbAgentKind: nextAg.kind,
        dbAgentOwnerId: nextAg.owner_id,
        prevEffId,
        prevEffName,
        nextEffId: String(nextAg.id),
        nextEffName: nextAg.name,
        nextEffKind: nextAg.kind || 'external',
        publicOrigin: nextOrigin,
        updatedGrant: null,
      };
    };

    const syncWorkflowMasterAgentTx = async (b, agRes) => {
      const isMaster = b.role === 'master' || b.track === 'lead' || b.branch_key === 'lead';
      if (!isMaster || !agRes?.changed) return false;
      const oldWfId = String(workflow.target_agent_id || 'managed-default');
      if (String(agRes.nextEffId) === oldWfId) return false;
      // Preserve live sessions on sibling branches that previously inherited the old workflow default
      await cx.query(
        `UPDATE tuning_branches
         SET target_agent_id=$2, target_agent_name=$3, target_agent_kind=$4, target_agent_owner_id=$5, updated_at=now()
         WHERE workflow_id=$1 AND id<>$6
           AND target_agent_id IS NULL
           AND delegation_status <> 'accepted'
           AND status NOT IN ('completed', 'cancelled')
           AND session_id IS NOT NULL AND session_id NOT LIKE 'agy_pending_%'`,
        [
          workflowId,
          workflow.target_agent_id || null,
          workflow.target_agent_name || null,
          workflow.target_agent_kind || null,
          workflow.created_by || null,
          b.id,
        ],
      );
      await cx.query(
        `UPDATE tuning_workflows
         SET target_agent_id=$2, target_agent_name=$3, target_agent_kind=$4, codexweb_origin=$5, updated_at=now()
         WHERE id=$1`,
        [workflowId, agRes.nextEffId, agRes.nextEffName, agRes.nextEffKind || 'external', agRes.publicOrigin],
      );
      workflow.target_agent_id = agRes.nextEffId;
      workflow.target_agent_name = agRes.nextEffName;
      workflow.target_agent_kind = agRes.nextEffKind || 'external';
      workflow.codexweb_origin = agRes.publicOrigin;
      // Lead now IS the workflow default, so store NULL on lead branch row
      agRes.dbAgentId = null;
      agRes.dbAgentName = null;
      agRes.dbAgentKind = null;
      agRes.dbAgentOwnerId = null;
      return true;
    };

    if (action === 'force_pause') {
      const reason = String(rawInput.reason || '用户手动暂停').slice(0, 400);
      const targetKey = rawInput.branch_key ? String(rawInput.branch_key) : null;
      if (targetKey) {
        const b = await getBranch(targetKey);
        await assertBranchNotQuarantined(cx, workflowId, b, '暂停分支');
        // G07 & H01: Terminal or never-started (queued) branches MUST NOT be overwritten to paused!
        ensure(
          !['cancelled', 'completed', 'queued'].includes(b.status),
          'INVALID_STATE',
          b.status === 'queued'
            ? `分支 ${b.branch_key} 尚未启动 (queued)，无需暂停`
            : `分支 ${b.branch_key} 已处于终态 (${b.status})，不可执行暂停；如需重启请通过显式重开流程`,
          409,
        );
        // I02 & K02: Check BOTH in-flight LLM turn AND live/stale external jobs BEFORE touching leases!
        const inFlightDisps = await many(
          `SELECT id FROM tuning_dispatches WHERE workflow_id=$1 AND branch_key=$2 AND status='claimed' AND action IN ('dsh_turn','handoff_resume')`,
          [workflowId, b.branch_key],
          cx,
        );
        const hasInFlightLlm = b.status === 'running' || inFlightDisps.length > 0;
        const stopRes = await transitionBranchLeasesOnStop(cx, workflowId, b, {
          hasInFlightLlm,
          mode: 'pause',
          reason,
        });
        const released = stopRes.released;
        const stopping = stopRes.stopping;
        const quarantined = stopRes.quarantined;
        if (released.length) {
          await appendResourceHistory(cx, workflowId, {
            action: 'release_on_pause',
            branch_key: b.branch_key,
            server: released[0].server_id,
            dies: released.map(l => l.die_id),
            note: `分支暂停，自动归还 ${released.length} 张共享卡位：${reason}`,
          });
        }
        await supersedeExecutionDispatches(cx, workflowId, b.branch_key);
        const nowIso = new Date().toISOString();
        const prevEj = b.runtime_context_json?.external_job;
        const nextRt = {
          ...(b.runtime_context_json || {}),
          pause_origin: 'manual_branch',
          paused_at: nowIso,
          ...(stopRes.stop_wait ? { stop_pending: true, stop_wait: stopRes.stop_wait } : {}),
          ...(stopRes.stale_job_quarantined && prevEj ? { external_job: { ...prevEj, status: 'stale', updated_at: nowIso } } : {}),
          ...(stopRes.job_id && !stopRes.stale_job_quarantined && prevEj ? { external_job: { ...prevEj, stop_requested: true, stop_requested_at: nowIso } } : {}),
        };
        const nextBranchStatus = stopRes.stale_job_quarantined ? 'quarantined' : 'paused';
        const keepResourceNode = stopping.length > 0 || quarantined.length > 0;
        const summaryText = stopRes.stale_job_quarantined
          ? stopRes.quarantine_reason
          : stopping.length
            ? `已下发人工暂停，${stopping.length} 张卡位保持停止确认中 (stopping)${stopRes.job_id ? `（等待外部作业 ${stopRes.job_id} 退出回执）` : ''}待停机回执后放卡: ${reason}`
            : `已人工暂停并释放 ${released.length} 张共享卡: ${reason}`;
        const nextRtWithMeta = withFreshSummaryMeta(nextRt, {
          text: summaryText,
          source: stopRes.stale_job_quarantined ? 'control:stale_job_quarantine' : 'control:force_pause',
          workflow,
          branch: b,
          at: nowIso,
        });
        const updated = await one(
          `UPDATE tuning_branches SET status=$5, epoch=epoch+1, quarantine_reason=CASE WHEN $6 THEN $7 ELSE quarantine_reason END, current_resource_node=CASE WHEN $4 THEN current_resource_node ELSE NULL END, runtime_context_json=$3, last_summary=$2, updated_at=now() WHERE id=$1 RETURNING *`,
          [
            b.id,
            summaryText,
            JSON.stringify(nextRtWithMeta),
            keepResourceNode,
            nextBranchStatus,
            stopRes.stale_job_quarantined,
            stopRes.quarantine_reason || null,
          ],
          cx,
        );
        const b2 = updated;
        await enqueueDispatch(cx, workflow, workflow.task_number, b2, 'pause_branch', { reason });
        await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, stopRes.stale_job_quarantined ? 'branch_quarantined' : 'branch_paused',
          stopRes.stale_job_quarantined
            ? `暂停分支 ${b2.branch_key} 时检测到外部作业失联，已自动隔离冻结 ${quarantined.length} 卡`
            : stopping.length
              ? `暂停分支 ${b2.branch_key}（${stopping.length} 卡停止确认中${stopRes.job_id ? `，待外部作业 ${stopRes.job_id} 确认退出` : ''}，停机确认后自动归还）`
              : `暂停分支 ${b2.branch_key}（释放 ${released.length} 卡）`,
          { reason, epoch: b2.epoch, released: released.length, stopping: stopping.length, quarantined: quarantined.length, job_id: stopRes.job_id, pause_origin: 'manual_branch' });
        return { workflow, branch: b2, released_leases: released, stopping_leases: stopping, quarantined_leases: quarantined };
      }
      // H02: Late global force_pause MUST NEVER hijack completed or waiting_review workflows!
      ensure(
        workflow.status !== 'completed',
        'WORKFLOW_COMPLETED',
        '工作流已验收结项，迟到的全局强停已被拦截，不可改写结项状态',
        409,
      );
      ensure(
        workflow.status !== 'waiting_review',
        'WORKFLOW_WAITING_REVIEW',
        '工作流已进入待独立审核状态，迟到的全局强停已被拦截以保护送审单；如需继续调优或紧急停机请先显式撤回送审单',
        409,
      );
      if (workflow.status === 'paused') {
        return { workflow, branches: [], idempotent: true };
      }
      // I02 & K02: Detect BOTH live LLM turns AND active/stale external jobs BEFORE touching any leases!
      const inFlightClaimed = await many(
        `SELECT DISTINCT branch_key FROM tuning_dispatches WHERE workflow_id=$1 AND status='claimed' AND action IN ('dsh_turn','handoff_resume')`,
        [workflowId],
        cx,
      );
      const claimedKeySet = new Set(inFlightClaimed.map(r => r.branch_key));
      const candidateBranches = await many(
        `SELECT * FROM tuning_branches WHERE workflow_id=$1 AND status IN ('running','idle','waiting_answer') FOR UPDATE`,
        [workflowId],
        cx,
      );

      await supersedeExecutionDispatches(cx, workflowId);
      const nextWf = await one(
        `UPDATE tuning_workflows SET status='paused', stage='paused', epoch=epoch+1, updated_at=now() WHERE id=$1 RETURNING *`,
        [workflowId],
        cx,
      );
      const stoppingAll = [];
      const releasedAll = [];
      const quarantinedAll = [];
      const liveBranches = [];
      const nowIso = new Date().toISOString();
      for (const cb of candidateBranches) {
        const hasInFlightLlm = cb.status === 'running' || claimedKeySet.has(cb.branch_key);
        const stopRes = await transitionBranchLeasesOnStop(cx, workflowId, cb, {
          hasInFlightLlm,
          mode: 'global_pause',
          reason,
        });
        stoppingAll.push(...stopRes.stopping);
        releasedAll.push(...stopRes.released);
        quarantinedAll.push(...stopRes.quarantined);
        const prevEj = cb.runtime_context_json?.external_job;
        const nextRt = {
          ...(cb.runtime_context_json || {}),
          pause_origin: 'global_workflow',
          paused_at: nowIso,
          ...(stopRes.stop_wait ? { stop_pending: true, stop_wait: stopRes.stop_wait } : {}),
          ...(stopRes.stale_job_quarantined && prevEj ? { external_job: { ...prevEj, status: 'stale', updated_at: nowIso } } : {}),
          ...(stopRes.job_id && !stopRes.stale_job_quarantined && prevEj ? { external_job: { ...prevEj, stop_requested: true, stop_requested_at: nowIso } } : {}),
        };
        const nextSt = stopRes.stale_job_quarantined ? 'quarantined' : 'paused';
        const keepNode = stopRes.stopping.length > 0 || stopRes.quarantined.length > 0;
        const msg = stopRes.stale_job_quarantined
          ? stopRes.quarantine_reason
          : stopRes.stopping.length > 0
            ? `工作流已强停，原在途作业卡位进入停止确认中 (stopping)${stopRes.job_id ? `（等待外部作业 ${stopRes.job_id} 退出回执）` : ''}，确认停机后自动放卡: ${reason}`
            : `工作流已强停并归还共享算力: ${reason}`;
        const updatedCb = await one(
          `UPDATE tuning_branches
           SET status=$2, epoch=epoch+1,
               quarantine_reason=CASE WHEN $6 THEN $7 ELSE quarantine_reason END,
               current_resource_node=CASE WHEN $5 THEN current_resource_node ELSE NULL END,
               runtime_context_json=$3, last_summary=$4, updated_at=now()
           WHERE id=$1 RETURNING *`,
          [
            cb.id,
            nextSt,
            JSON.stringify(withFreshSummaryMeta(nextRt, { text: msg, source: 'control:force_pause', workflow: nextWf, branch: cb, at: nowIso })),
            msg,
            keepNode,
            stopRes.stale_job_quarantined,
            stopRes.quarantine_reason || null,
          ],
          cx,
        );
        liveBranches.push(updatedCb);
      }
      // Also protect any non-running branch (e.g. paused/signed) whose active leases shouldn't leak if external job is active/stale
      const otherActiveLeases = await many(
        `SELECT DISTINCT l.branch_key FROM tuning_leases l WHERE l.workflow_id=$1 AND l.state='active'`,
        [workflowId],
        cx,
      );
      for (const row of otherActiveLeases) {
        const ob = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2 FOR UPDATE`, [workflowId, row.branch_key], cx);
        if (!ob) continue;
        const stopRes = await transitionBranchLeasesOnStop(cx, workflowId, ob, {
          hasInFlightLlm: claimedKeySet.has(ob.branch_key),
          mode: 'global_pause',
          reason,
        });
        stoppingAll.push(...stopRes.stopping);
        releasedAll.push(...stopRes.released);
        quarantinedAll.push(...stopRes.quarantined);
        if (stopRes.stop_wait || stopRes.stale_job_quarantined) {
          const prevEj = ob.runtime_context_json?.external_job;
          const nextRt = {
            ...(ob.runtime_context_json || {}),
            ...(stopRes.stop_wait ? { stop_pending: true, stop_wait: stopRes.stop_wait } : {}),
            ...(stopRes.stale_job_quarantined && prevEj ? { external_job: { ...prevEj, status: 'stale', updated_at: nowIso } } : {}),
            ...(stopRes.job_id && !stopRes.stale_job_quarantined && prevEj ? { external_job: { ...prevEj, stop_requested: true, stop_requested_at: nowIso } } : {}),
          };
          await cx.query(
            `UPDATE tuning_branches SET status=CASE WHEN $3 THEN 'quarantined' ELSE status END, quarantine_reason=CASE WHEN $3 THEN $4 ELSE quarantine_reason END, runtime_context_json=$2, updated_at=now() WHERE id=$1`,
            [ob.id, JSON.stringify(nextRt), stopRes.stale_job_quarantined, stopRes.quarantine_reason || null],
          );
        }
      }
      if (releasedAll.length) {
        await appendResourceHistory(cx, workflowId, {
          action: 'release_on_pause',
          branch_key: 'all',
          server: releasedAll[0].server_id,
          dies: releasedAll.map(l => l.die_id),
          note: `工作流暂停，归还 ${releasedAll.length} 张空闲分支共享卡位：${reason}`,
        });
      }
      for (const b of liveBranches) {
        await enqueueDispatch(cx, nextWf, workflow.task_number, b, 'pause_branch', { reason, force_stop: true });
      }
      await emitTuningEvent(cx, nextWf, actor.id, 'lead', 'force_paused',
        stoppingAll.length || quarantinedAll.length
          ? `已强停工作流（立即归还 ${releasedAll.length} 张卡，${stoppingAll.length} 张在途作业卡位停止确认中，${quarantinedAll.length} 张失联隔离冻结）`
          : `已强停工作流并归还 ${releasedAll.length} 张共享卡`,
        { reason, affected_branches: liveBranches.map(b => b.branch_key), released_count: releasedAll.length, stopping_count: stoppingAll.length, quarantined_count: quarantinedAll.length });
      await syncTuningCheckpointToTaskTx(cx, nextWf, {
        memberId: actor.id,
        branchKey: 'lead',
        stage: '工作流暂停 · lead',
        kind: 'blocked',
        reportedState: 'paused',
        summary: `### ⏸️ 工作流已暂停\n\n- **暂停原因**：${reason}\n- **涉及分支**：${liveBranches.map(b => `\`${b.branch_key}\``).join('、') || '无'}\n- **卡位状态**：立即归还 ${releasedAll.length} 张，停止确认中 ${stoppingAll.length} 张，隔离冻结 ${quarantinedAll.length} 张`,
        blockers: [reason],
        nextActions: ['待人工确认或解除阻塞后在智能体工作台恢复执行'],
        source: actor.source === 'web' ? 'web' : 'mcp',
        collaboration: `A2A 工作流暂停 · 涉及 ${liveBranches.length} 个分支`,
      });
      return { workflow: nextWf, branches: liveBranches, released_leases: releasedAll, stopping_leases: stoppingAll, quarantined_leases: quarantinedAll };
    }

    if (action === 'resume') {
      const targetKey = rawInput.branch_key ? String(rawInput.branch_key) : null;
      const reason = String(rawInput.reason || '经人工明确授权恢复执行').slice(0, 400);
      if (targetKey) {
        assertWorkflowExecutable(workflow, null, '恢复单个分支');
        const b = await getBranch(targetKey);
        await assertBranchNotQuarantined(cx, workflowId, b, '恢复分支');
        await assertBranchNotStopping(cx, workflowId, b, '恢复分支');
        ensure(['paused', 'paused_guardrail', 'queued'].includes(b.status), 'INVALID_STATE', `当前分支状态 ${b.status} 不可直接恢复`, 409);
        if (b.track === 'track_formal' && !b.design_ready) {
          ensure(false, 'DESIGN_READY_REQUIRED', 'Track-Formal 正式集成线需先通过 DESIGN_READY 门禁方可启动', 409);
        }
        const targetDies = Array.isArray(rawInput.dies) ? z.array(dieSchema).max(16).parse(rawInput.dies) : (b.dies_json || []);
        if (targetDies.length) {
          await allocateLeases(cx, workflowId, b.branch_key, targetDies);
        }
        const openWaitsCnt = Number((await one(`SELECT count(*)::int AS cnt FROM tuning_waits WHERE workflow_id=$1 AND from_branch=$2 AND status='open'`, [workflowId, b.branch_key], cx))?.cnt || 0);
        const resumedStatus = openWaitsCnt > 0 ? 'waiting_answer' : 'idle';
        const clearedRt = { ...(b.runtime_context_json || {}) };
        const wasNeverStarted = b.status === 'queued' || clearedRt.never_started === true;
        delete clearedRt.pause_origin;
        delete clearedRt.never_started;
        if (!clearedRt.started_at) clearedRt.started_at = new Date().toISOString();
        // L07: ONLY set first_started_epoch on genuine first start from queued/never_started (NEVER overwrite on pause/resume of an already-started branch!)
        if (wasNeverStarted) {
          clearedRt.first_started_epoch = Number(b.epoch || 1) + 1;
        } else if (clearedRt.first_started_epoch == null) {
          clearedRt.first_started_epoch = 1;
        }
        const resumedSummary = openWaitsCnt > 0
          ? `已恢复但仍有 ${openWaitsCnt} 个跨分支待回复依赖，继续等待: ${reason}`
          : `已切回待命就绪（等待下发指令，当前 CodexWeb 未执行推理）: ${reason}`;
        const resumedRt = withFreshSummaryMeta(clearedRt, { text: resumedSummary, source: 'control:resume', workflow, branch: b });
        const b2 = await one(
          `UPDATE tuning_branches SET status=$4, epoch=epoch+1, dies_json=$3, current_resource_node=$5, runtime_context_json=$6, no_progress_rounds=0, guardrail_review_pending=false, last_summary=$2, updated_at=now()
           WHERE id=$1 RETURNING *`,
          [
            b.id,
            resumedSummary,
            JSON.stringify(targetDies),
            resumedStatus,
            targetDies.length ? targetDies[0].server : null,
            JSON.stringify(resumedRt),
          ],
          cx,
        );
        await refreshGuardrailTotals(cx, workflowId);
        if (resumedStatus === 'idle') {
          await enqueueDispatch(cx, workflow, workflow.task_number, b2, 'resume_branch', { reason });
        }
        await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'branch_resumed', `恢复分支 ${b2.branch_key}`, { reason, epoch: b2.epoch, dies: targetDies, status: resumedStatus });
        return { workflow, branch: b2 };
      }
      ensure(workflow.status === 'paused', 'INVALID_STATE', '仅暂停中的工作流可整体恢复', 409);
      // K05 & L08: Recompute authoritative stage via the SINGLE shared baseline evaluator!
      const eligibleOnResume = await fetchEligibleExperiments(cx, workflowId, workflow.objective_version);
      const resumedStage = computeAuthoritativeRunningStage(eligibleOnResume, workflow.objective_json, workflow.objective_version);
      const nextWf = await one(
        `UPDATE tuning_workflows SET status='running', stage=$2, epoch=epoch+1, updated_at=now() WHERE id=$1 RETURNING *`,
        [workflowId, resumedStage],
        cx,
      );
      // F10: Global resume ONLY restores branches paused by global_workflow; preserves manual_branch & paused_guardrail!
      const paused = await many(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND status='paused'`, [workflowId], cx);
      const resumed = [];
      const keptManualPaused = [];
      for (const b of paused) {
        const pauseOrigin = b.runtime_context_json?.pause_origin;
        if (pauseOrigin === 'manual_branch' || pauseOrigin === 'reconciled') {
          keptManualPaused.push(b.branch_key);
          continue;
        }
        if (b.track === 'track_formal' && !b.design_ready) continue;
        if (b.runtime_context_json?.never_started === true) continue;
        const qLeases = await getQuarantinedLeases(cx, workflowId, b.branch_key);
        if (qLeases.length > 0) continue;
        const sLeases = await many(`SELECT id FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state='stopping'`, [workflowId, b.branch_key], cx);
        if (sLeases.length > 0 || b.runtime_context_json?.stop_pending === true) continue;
        if ((b.dies_json || []).length) await allocateLeases(cx, workflowId, b.branch_key, b.dies_json);
        const openWaitsCnt = Number((await one(`SELECT count(*)::int AS cnt FROM tuning_waits WHERE workflow_id=$1 AND from_branch=$2 AND status='open'`, [workflowId, b.branch_key], cx))?.cnt || 0);
        const nextSt = openWaitsCnt > 0 ? 'waiting_answer' : 'idle';
        const clearedRt = { ...(b.runtime_context_json || {}) };
        delete clearedRt.pause_origin;
        if (b.role === 'master') {
          clearedRt.consecutive_no_progress_pulses = 0;
          delete clearedRt.auto_escalated_at;
          delete clearedRt.auto_escalated_wait_id;
        }
        const pendingRulesSyncVer = b.role === 'master' ? Number(clearedRt.pending_rules_sync_version || 0) : 0;
        if (pendingRulesSyncVer > 0) delete clearedRt.pending_rules_sync_version;
        if (clearedRt.first_started_epoch == null) clearedRt.first_started_epoch = 1;
        const glSum = openWaitsCnt > 0 ? `随工作流恢复，仍有 ${openWaitsCnt} 个跨分支提问待回复` : `随工作流恢复至待命状态: ${reason}`;
        const glRt = withFreshSummaryMeta(clearedRt, { text: glSum, source: 'control:resume', workflow: nextWf, branch: b });
        const b2 = await one(
          `UPDATE tuning_branches SET status=$3, epoch=epoch+1, current_resource_node=$4, runtime_context_json=$5, no_progress_rounds=0, guardrail_review_pending=false, last_summary=$2, updated_at=now()
           WHERE id=$1 RETURNING *`,
          [
            b.id,
            glSum,
            nextSt,
            (b.dies_json || []).length ? b.dies_json[0].server : null,
            JSON.stringify(glRt),
          ],
          cx,
        );
        resumed.push(b2);
        if (nextSt === 'idle') {
          await enqueueDispatch(cx, nextWf, workflow.task_number, b2, 'resume_branch', { reason });
          if (pendingRulesSyncVer > 0) {
            const rInfo = resolveWorkflowRules(nextWf, workflow.task_number);
            const syncPrompt = [
              `[AM·TASK-${workflow.task_number} · 恢复运行并生效最新主控规则 (r${rInfo.version})]`,
              `工作流已恢复运行（原因：${reason}）。在暂停期间用户更新了主控默认协作、算力调度与落盘规则（版本 r${rInfo.version}），请立即按最新规则继续统筹调度，并将新规则同步下发给各子任务：`,
              `远端算力机统一落盘根目录：${rInfo.storage_root}/`,
              `--- 最新主控规则 (r${rInfo.version}) ---\n${rInfo.rules}`,
            ].join('\n');
            await enqueueDispatch(cx, nextWf, workflow.task_number, b2, 'dsh_turn', {
              run_label: `恢复并生效最新主控规则 (r${rInfo.version})`,
              prompt: syncPrompt,
              dsh_prompt: syncPrompt,
              steer_now: false,
              dedupe_suffix: `resume-rules-r${rInfo.version}-${Date.now()}`,
            });
          }
        }
      }
      await refreshGuardrailTotals(cx, workflowId);
      await emitTuningEvent(cx, nextWf, actor.id, 'lead', 'workflow_resumed',
        `工作流已恢复运行（恢复 ${resumed.length} 个全局暂停分支${keptManualPaused.length ? `，保留 ${keptManualPaused.length} 个人工单停分支：${keptManualPaused.join('、')}` : ''}）`,
        { reason, resumed: resumed.map(b => b.branch_key), kept_manual_paused: keptManualPaused });
      await syncTuningCheckpointToTaskTx(cx, nextWf, {
        memberId: actor.id,
        branchKey: 'lead',
        stage: '工作流恢复推进 · lead',
        kind: 'progress',
        reportedState: 'working',
        summary: `### ▶️ 工作流已恢复运行\n\n- **恢复说明**：${reason}\n- **已恢复分支**：${resumed.map(b => `\`${b.branch_key}\``).join('、') || '无'}${keptManualPaused.length ? `\n- **保持人工单停**：${keptManualPaused.map(k => `\`${k}\``).join('、')}` : ''}`,
        nextActions: ['由主控 lead 继续统筹调度并行子任务推进实验'],
        source: actor.source === 'web' ? 'web' : 'mcp',
        collaboration: `A2A 工作流恢复 · ${resumed.length} 个分支继续执行`,
      });
      const restored = await resumeCloseoutReviewsTx(cx, { ...nextWf, task_number: workflow.task_number }, actor.id);
      const refreshedWf = nextWf.closeout_json?.oversight_review
        ? await one('SELECT * FROM tuning_workflows WHERE id=$1', [workflowId], cx) : nextWf;
      return { workflow: refreshedWf, branches: resumed, kept_manual_paused: keptManualPaused,
        ...(restored.length ? { __postA2APushes: restored } : {}) };
    }

    if (action === 'mark_design_ready') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已验收结项，不可修改准入门禁状态', 409);
      const b = await getBranch(String(rawInput.branch_key || ''));
      const evidence = String(rawInput.evidence || '前置架构与任务书评审已通过').slice(0, 400);
      const nowIso = new Date().toISOString();
      const drSummary = `DESIGN_READY 已通过: ${evidence}`;
      const nextSteps = advanceStepFlow(b.step_flow_json, b, {
        stepId: 'design_ready_gate',
        status: 'done',
        evidence,
        objectiveVersion: workflow.objective_version,
        source: 'control:mark_design_ready',
        admittedOverride: true,
      });
      const nextRt = {
        ...(b.runtime_context_json || {}),
        summary_meta: { text: drSummary, source: 'control:mark_design_ready', id: `design_ready_${randomUUID().slice(0, 8)}`, objective_version: Number(workflow.objective_version), branch_epoch: Number(b.epoch), stage: workflow.stage, at: nowIso },
      };
      const b2 = await one(
        `UPDATE tuning_branches SET design_ready=true, step_flow_json=$3, runtime_context_json=$4, last_summary=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [b.id, drSummary, JSON.stringify(nextSteps), JSON.stringify(nextRt)],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'design_ready', `分支 ${b2.branch_key} 通过 DESIGN_READY 门禁`, { evidence });
      return { workflow, branch: b2 };
    }

    if (action === 'quarantine_branch') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      const reason = String(rawInput.reason || '执行器回执失败或远端设备失联，隔离该分支并冻结卡位').slice(0, 400);
      await supersedeExecutionDispatches(cx, workflowId, b.branch_key);
      const frozenSteps = freezeRunningSteps(b.step_flow_json, `分支隔离已暂停当前步骤: ${reason}`);
      const qSummary = `已隔离 (quarantined): ${reason}`;
      const qRt = withFreshSummaryMeta(b.runtime_context_json, { text: qSummary, source: 'control:quarantine_branch', workflow, branch: b });
      const b2 = await one(
        `UPDATE tuning_branches SET status='quarantined', epoch=epoch+1, quarantine_reason=$2, step_flow_json=$4, runtime_context_json=$5, last_summary=$3, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [b.id, reason, qSummary, JSON.stringify(frozenSteps), JSON.stringify(qRt)],
        cx,
      );
      // Freeze active/stopping leases into quarantined so no other branch can allocate these dies before reconcile!
      await cx.query(
        `UPDATE tuning_leases SET state='quarantined', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND state IN ('active','stopping')`,
        [workflowId, b2.branch_key],
      );
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'branch_quarantined', `单分支隔离 ${b2.branch_key}（其他分支不受影响）`, { reason });
      return { workflow, branch: b2 };
    }

    if (action === 'reconcile_branch') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      const qLeases = await getQuarantinedLeases(cx, workflowId, b.branch_key);
      const sLeases = await many(`SELECT * FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state='stopping'`, [workflowId, b.branch_key], cx);
      ensure(b.status === 'quarantined' || qLeases.length > 0 || sLeases.length > 0, 'INVALID_STATE', '仅隔离状态或存在冻结/待确认停机卡位的分支需要设备核对恢复', 409);
      ensure(rawInput.confirmed_clean === true, 'CONFIRMATION_REQUIRED', '必须显式确认远端设备与进程已清理 (confirmed_clean=true) 方可放卡', 400);
      const evidence = String(rawInput.evidence || '').trim().slice(0, 400);
      ensure(evidence.length >= 6, 'EVIDENCE_REQUIRED', '请填写具体的远端设备/进程核查证据（至少 6 个字符，如 npu-smi / docker ps 核查结果）', 400);
      const released = await releaseBranchLeases(cx, workflowId, b.branch_key, { includeQuarantined: true });
      if (released.length) {
        await appendResourceHistory(cx, workflowId, {
          action: 'reconcile_release',
          branch_key: b.branch_key,
          server: released[0].server_id,
          dies: released.map(l => l.die_id),
          note: `完成隔离现场核查并释放 ${released.length} 张卡位（核查人 ${actor.id}）：${evidence}`,
        });
      }
      const nextSt = b.status === 'quarantined' ? 'paused' : b.status;
      const baseCleanRt = { ...(b.runtime_context_json || {}) };
      delete baseCleanRt.stop_pending;
      delete baseCleanRt.stop_unverified;
      delete baseCleanRt.stop_wait;
      if (baseCleanRt.external_job && ['started', 'heartbeat', 'running', 'stopping', 'stale'].includes(baseCleanRt.external_job.status)) {
        baseCleanRt.external_job = {
          ...baseCleanRt.external_job,
          status: 'stopped',
          reconciled_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          summary: `经现场核查确认已清理: ${evidence}`,
        };
      }
      const recSummary = `设备核对清洁并释放 ${released.length} 张卡位: ${evidence}`;
      const nextRtBase = nextSt === 'paused'
        ? { ...baseCleanRt, pause_origin: 'reconciled', reconciled_at: new Date().toISOString() }
        : baseCleanRt;
      const nextRt = withFreshSummaryMeta(nextRtBase, { text: recSummary, source: 'control:reconcile_branch', workflow, branch: b });
      const b2 = await one(
        `UPDATE tuning_branches SET status=$3, epoch=epoch+1, current_resource_node=NULL, quarantine_reason=NULL, runtime_context_json=$4, last_summary=$2, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [b.id, recSummary, nextSt, JSON.stringify(nextRt)],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'branch_reconciled', `完成失联分支 ${b2.branch_key} 设备核对并释放卡位`, { evidence, released_count: released.length, released_dies: released.map(l => `${l.server_id}#Die${l.die_id}`) });
      return { workflow, branch: b2, released_leases: released };
    }

    // cancel_trial NEVER bypasses completed workflow, quarantine, or active/stale external jobs!
    if (action === 'cancel_trial') {
      ensure(
        workflow.status !== 'completed',
        'WORKFLOW_COMPLETED',
        '工作流已独立验收结项，迟到的取消试验已被拦截，不可改写已签收成果的来源分支状态',
        409,
      );
      const b = await getBranch(String(rawInput.branch_key || ''));
      ensure(b.role !== 'master', 'FORBIDDEN', '不可取消主控分支', 400);
      ensure(
        !['completed', 'cancelled'].includes(b.status),
        'BRANCH_TERMINAL',
        `分支 ${b.branch_key} 已处于终态 (${b.status})，不可执行取消试验`,
        409,
      );
      await assertBranchNotQuarantined(cx, workflowId, b, '取消试验');
      const reason = String(rawInput.reason || '取消探索试验并释放卡位供正式线使用').slice(0, 400);
      await assertCanTerminateOrCancelBranchTx(cx, workflow, b, {
        outcome: 'aborted',
        reason,
        actor,
        forceManual: actor.source === 'web' && rawInput.force_terminate_last_trunk === true,
      });
      const inFlightDisps = await many(
        `SELECT id FROM tuning_dispatches WHERE workflow_id=$1 AND branch_key=$2 AND status='claimed' AND action IN ('dsh_turn','handoff_resume')`,
        [workflowId, b.branch_key],
        cx,
      );
      const hasInFlightLlm = b.status === 'running' || inFlightDisps.length > 0;
      const stopRes = await transitionBranchLeasesOnStop(cx, workflowId, b, {
        hasInFlightLlm,
        mode: 'cancel',
        reason,
      });
      const released = stopRes.released;
      const stopping = stopRes.stopping;
      const quarantined = stopRes.quarantined;
      await supersedeExecutionDispatches(cx, workflowId, b.branch_key);
      if (released.length) {
        await appendResourceHistory(cx, workflowId, {
          action: 'release_on_cancel',
          branch_key: b.branch_key,
          server: released[0].server_id,
          dies: released.map(l => l.die_id),
          note: `取消试验分支，归还 ${released.length} 张共享卡位：${reason}`,
        });
      }
      const nowIso = new Date().toISOString();
      const prevEj = b.runtime_context_json?.external_job;
      const nextRt = {
        ...(b.runtime_context_json || {}),
        cancel_reason: 'manual_cancel',
        cancelled_at: nowIso,
        ...(stopRes.stop_wait ? { stop_pending: true, stop_wait: stopRes.stop_wait } : {}),
        ...(stopRes.stale_job_quarantined && prevEj ? { external_job: { ...prevEj, status: 'stale', updated_at: nowIso } } : {}),
        ...(stopRes.job_id && !stopRes.stale_job_quarantined && prevEj ? { external_job: { ...prevEj, stop_requested: true, stop_requested_at: nowIso } } : {}),
      };
      const nextSt = stopRes.stale_job_quarantined ? 'quarantined' : 'cancelled';
      const keepNode = stopping.length > 0 || quarantined.length > 0;
      const summaryText = stopRes.stale_job_quarantined
        ? stopRes.quarantine_reason
        : stopping.length > 0
          ? `已取消试验，${stopping.length} 张卡位保持停止确认中 (stopping)${stopRes.job_id ? `（待外部作业 ${stopRes.job_id} 退出回执）` : ''}: ${reason}`
          : `已取消试验并放卡 (${released.length} 卡): ${reason}`;
      const nextRtWithMeta = withFreshSummaryMeta(nextRt, {
        text: summaryText,
        source: stopRes.stale_job_quarantined ? 'control:stale_job_quarantine' : 'control:cancel_trial',
        workflow,
        branch: b,
        at: nowIso,
      });
      const b2 = await one(
        `UPDATE tuning_branches SET status=$5, epoch=epoch+1, current_resource_node=CASE WHEN $4 THEN current_resource_node ELSE NULL END, quarantine_reason=CASE WHEN $6 THEN $7 ELSE NULL END, runtime_context_json=$3, last_summary=$2, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [b.id, summaryText, JSON.stringify(nextRtWithMeta), keepNode, nextSt, stopRes.stale_job_quarantined, stopRes.quarantine_reason || null],
        cx,
      );
      await enqueueDispatch(cx, workflow, workflow.task_number, b2, 'cancel_trial', { reason });
      if (nextSt === 'cancelled') {
        await autoCloseBranchNonBlockerFindingsTx(cx, workflow, b2.branch_key, actor.id, `分支 ${b2.branch_key} 已取消试验（${reason}），遗留非阻断监管提醒自动归档`);
      }
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, stopRes.stale_job_quarantined ? 'branch_quarantined' : 'trial_cancelled',
        stopRes.stale_job_quarantined
          ? `取消试验 ${b2.branch_key} 时外部作业失联，已冻结 ${quarantined.length} 卡转入隔离`
          : stopping.length > 0
            ? `取消试验分支 ${b2.branch_key}（${stopping.length} 卡停止确认中待停机回执后放卡）`
            : `取消试验分支 ${b2.branch_key} 并释放 ${released.length} 张卡位`,
        { reason, released_count: released.length, stopping_count: stopping.length, quarantined_count: quarantined.length, job_id: stopRes.job_id });
      return { workflow, branch: b2, released_leases: released, stopping_leases: stopping, quarantined_leases: quarantined };
    }

    if (action === 'partial_accept') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已独立验收结项，不可再执行局部签收', 409);
      const b = await getBranch(String(rawInput.branch_key || ''));
      await assertBranchNotQuarantined(cx, workflowId, b, '局部签收');
      ensure(b.track !== 'track_fast', 'TRACK_FAST_NO_SIGN', 'Track-Fast 快速原型仅限沙箱验证，须升级至 Track-Formal 并通过 DESIGN_READY 后才可局部签收', 409);
      if (b.track === 'track_formal') {
        ensure(b.design_ready, 'DESIGN_READY_REQUIRED', 'Track-Formal 局部签收前须通过 DESIGN_READY 门禁', 409);
      }
      const note = String(rawInput.note || '阶段性指标与精度已验证，执行局部签收').slice(0, 400);
      const nowIso = new Date().toISOString();
      const signSummary = `局部签收 (目标 v${workflow.objective_version}): ${note}`;
      // J03 & J04: Do NOT retroactively mark unexecuted steps 'done' — only close the partial_sign_release step and freeze any stale 'running' step to 'skipped'!
      const closedRunning = (Array.isArray(b.step_flow_json) ? b.step_flow_json : []).map(s => (
        s.status === 'running'
          ? { ...s, status: 'skipped', skip_reason: '分支已完成局部签收，未收到该步骤单独完成回执', updated_at: nowIso }
          : { ...s }
      ));
      const curSteps = advanceStepFlow(closedRunning, b, {
        stepId: 'partial_sign_release',
        status: 'done',
        evidence: note,
        objectiveVersion: workflow.objective_version,
        source: 'control:partial_accept',
      });
      const nextRt = {
        ...(b.runtime_context_json || {}),
        summary_meta: { text: signSummary, source: 'control:partial_accept', id: `partial-v${workflow.objective_version}`, stage: workflow.stage, at: nowIso },
      };
      const b2 = await one(
        `UPDATE tuning_branches SET status='signed', signed_at=now(), signed_by=$2, signed_objective_version=$3, step_flow_json=$5, runtime_context_json=$6, last_summary=$4, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [b.id, actor.id, workflow.objective_version, signSummary, JSON.stringify(curSteps), JSON.stringify(nextRt)],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'partial_accepted', `分支 ${b2.branch_key} 完成局部签收 (目标 v${workflow.objective_version})`, { note });
      return { workflow, branch: b2 };
    }

    // change_objective: REQUIRED optimistic concurrency lock (expected_version, F15!), invalidates ALL old scores & unsigns branches, atomically syncs tasks.status!
    if (action === 'change_objective') {
      ensure(rawInput.expected_version != null, 'EXPECTED_VERSION_REQUIRED', '修改目标必须携带基准版本号 expected_version 以防并发静默覆盖', 400);
      const expectedV = z.number().int().positive().parse(Number(rawInput.expected_version));
      ensure(
        expectedV === Number(workflow.objective_version),
        'OBJECTIVE_VERSION_CONFLICT',
        `目标已被其他窗口更新至 v${workflow.objective_version}（当前草稿基于 v${expectedV}），已阻止覆盖。请载入最新目标后再确认提交`,
        409,
        { current_version: workflow.objective_version, current_objective: workflow.objective_json },
      );
      const parsedNextObj = objectiveSchema.parse(rawInput.objective);
      const prevObj = workflow.objective_json && typeof workflow.objective_json === 'object' ? workflow.objective_json : {};
      const nextObj = {
        ...parsedNextObj,
        ...(parsedNextObj.orchestration_rules === undefined && prevObj.orchestration_rules !== undefined ? { orchestration_rules: prevObj.orchestration_rules } : {}),
        ...(parsedNextObj.orchestration_rules_version === undefined && prevObj.orchestration_rules_version !== undefined ? { orchestration_rules_version: prevObj.orchestration_rules_version } : {}),
        ...(parsedNextObj.orchestration_rules_updated_at === undefined && prevObj.orchestration_rules_updated_at !== undefined ? { orchestration_rules_updated_at: prevObj.orchestration_rules_updated_at } : {}),
        ...(parsedNextObj.remote_storage_root === undefined && prevObj.remote_storage_root !== undefined ? { remote_storage_root: prevObj.remote_storage_root } : {}),
      };
      const reason = String(rawInput.reason || '业务调整调优目标').slice(0, 400);
      const nextVersion = workflow.objective_version + 1;
      const prevBest = workflow.current_best_json || {};
      const staleBest = {
        ...prevBest,
        stale_for_objective: true,
        evaluated_at_version: prevBest.objective_version ?? workflow.objective_version,
        objective_version: prevBest.objective_version ?? workflow.objective_version,
      };
      const wasReviewOrDone = ['waiting_review', 'completed'].includes(workflow.status);
      const prevCloseout = workflow.closeout_json && typeof workflow.closeout_json === 'object' ? workflow.closeout_json : {};
      const nextCloseoutOnObjChange = prevCloseout.status && prevCloseout.status !== 'not_started'
        ? {
            ...prevCloseout,
            status: 'invalidated',
            revision: Number(prevCloseout.revision || 0) + 1,
            invalidated_reason: `目标已升级至 v${nextVersion}，基于旧目标 v${workflow.objective_version} 的收尾复现包与稳态复测已自动失效`,
            invalidated_at: new Date().toISOString(),
          }
        : {};
      // L08 + Closeout: Upgrading objective invalidates all prior experiments & closeout -> a running workflow MUST return to single_boot_baseline until a valid v(next) baseline lands!
      const hasCandPatch = rawInput.candidate_resources !== undefined;
      const nextCands = hasCandPatch ? z.array(candidateResourceSchema).max(200).parse(rawInput.candidate_resources) : null;
      const nextHwProfile = hasCandPatch
        ? (String(rawInput.hardware_profile || '').trim() || summarizeCandidateResources(nextCands))
        : workflow.hardware_profile;
      const nextWf = await one(
        `UPDATE tuning_workflows
         SET objective_version=$2, objective_json=$3, current_best_json=$4, waiver_json=NULL, delivery_review_json=NULL,
             closeout_json=$5,
             candidate_resources_json=COALESCE($6::jsonb, candidate_resources_json),
             hardware_profile=$7,
             status=CASE WHEN status IN ('waiting_review','completed') THEN 'running' ELSE status END,
             stage=CASE WHEN status='paused' THEN 'paused' ELSE 'single_boot_baseline' END,
             epoch=epoch+1, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [
          workflowId,
          nextVersion,
          JSON.stringify(nextObj),
          JSON.stringify(staleBest),
          JSON.stringify(nextCloseoutOnObjChange),
          hasCandPatch ? JSON.stringify(nextCands) : null,
          nextHwProfile,
        ],
        cx,
      );
      if (wasReviewOrDone) {
        await cx.query(`UPDATE tasks SET status='in_progress', version=version+1, updated_at=now() WHERE id=$1`, [workflow.task_id]);
      }
      await cx.query('UPDATE tuning_experiments SET stale_for_objective=true, accepted=false WHERE workflow_id=$1 AND objective_version < $2', [workflowId, nextVersion]);
      await cx.query(
        `UPDATE tuning_branches
         SET runtime_context_json = (COALESCE(runtime_context_json, '{}'::jsonb) - 'auto_escalated_at' - 'auto_escalated_wait_id')
           || jsonb_build_object('consecutive_no_progress_pulses', 0)
         WHERE workflow_id=$1 AND (role='master' OR branch_key='lead')`,
        [workflowId],
      );
      const unsigned = await many(
        `UPDATE tuning_branches
         SET status=CASE WHEN $2='paused' THEN 'paused' ELSE 'idle' END,
             signed_at=NULL, signed_by=NULL, signed_objective_version=NULL,
             epoch=epoch+1, last_summary=$3, updated_at=now()
         WHERE workflow_id=$1 AND status IN ('signed','completed') RETURNING *`,
        [workflowId, nextWf.status, `目标升级至 v${nextVersion}，旧签收/结论已失效并待命重测`],
        cx,
      );
      // Surface previously auto-converged exploratory branches (distinguished from manual cancel) so lead/user can explicitly decide whether to reopen!
      const autoConvergedRows = await many(
        `SELECT branch_key, title FROM tuning_branches
         WHERE workflow_id=$1 AND status='cancelled' AND runtime_context_json->>'cancel_reason' = 'goal_achieved'`,
        [workflowId],
        cx,
      );
      // G01: Supersede ALL queued execution dispatches belonging to older objective versions BEFORE enqueuing v(next) sync!
      const supersededOld = await many(
        `UPDATE tuning_dispatches
         SET status='superseded',
             result_json=COALESCE(result_json, '{}'::jsonb) || $3::jsonb,
             updated_at=now()
         WHERE workflow_id=$1
           AND status='pending'
           AND action NOT IN ('pause_branch', 'cancel_trial', 'stop_workflow')
           AND COALESCE(objective_version, (payload_json->>'objective_version')::int, 0) < $2
         RETURNING id, branch_key, action`,
        [
          workflowId,
          nextVersion,
          JSON.stringify({ superseded_by_objective_change: true, from_version: workflow.objective_version, to_version: nextVersion, superseded_at: new Date().toISOString() }),
        ],
        cx,
      );
      if (nextWf.status === 'running') {
        const activeBranches = await many(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND status IN ('running','idle')`, [workflowId], cx);
        for (const b of activeBranches) {
          await enqueueDispatch(cx, nextWf, workflow.task_number, b, 'sync_objective', { reason, objective_version: nextVersion, dedupe_suffix: `objv${nextVersion}` });
        }
      }
      await emitTuningEvent(cx, nextWf, actor.id, 'lead', 'objective_changed',
        `目标已变更为 v${nextVersion}（旧成绩与 ${unsigned.length} 个旧局部签收已失效${supersededOld.length ? `，挂起作废 ${supersededOld.length} 条旧目标排队指令` : ''}${autoConvergedRows.length ? `；另有 ${autoConvergedRows.length} 个因旧目标达标自动收敛的探索分支可按需重开` : ''}）`,
        {
          reason,
          objective: nextObj,
          unsigned_branches: unsigned.map(b => b.branch_key),
          reopenable_branches: autoConvergedRows.map(b => b.branch_key),
          superseded_dispatches: supersededOld.map(d => ({ id: d.id, branch_key: d.branch_key, action: d.action })),
          task_status_synced: wasReviewOrDone ? 'in_progress' : undefined,
        });
      const autoOvPushes = nextWf.status === 'running'
        ? await maybeTriggerAutoOversightTx(cx, { ...nextWf, task_number: workflow.task_number }, actor.id, {
            focus: 'plan_critique',
            triggerKind: 'objective_changed',
            triggerKey: `objective_v${nextVersion}`,
            customNote: `工作流目标已升级至 v${nextVersion}（原因：${reason}），请批判新目标合理性与后续分支编排方案`,
            bypassCooldown: true,
          })
        : [];
      return {
        workflow: nextWf,
        unsigned_branches: unsigned,
        reopenable_branches: autoConvergedRows,
        superseded_dispatches: supersededOld,
        ...(hasCandPatch ? { __postSyncComputeEnv: { workflowId, branchKey: null, force: true } } : {}),
        ...(autoOvPushes.length ? { __postA2APushes: autoOvPushes } : {}),
      };
    }

    if (action === 'update_candidate_resources') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已验收结项，不可修改候选算力池', 409);
      const canEditPool = actor.id === workflow.created_by || ['owner', 'admin'].includes(actor.role);
      ensure(canEditPool, 'FORBIDDEN', '仅任务发起人或管理员可调整候选算力池', 403);
      const nextCands = z.array(candidateResourceSchema).max(200).parse(rawInput.candidate_resources ?? []);
      const prevCands = Array.isArray(workflow.candidate_resources_json) ? workflow.candidate_resources_json : [];
      const prevKeySet = new Set(prevCands.map(c => String(c.resource_id || c.node || c.label)));
      const nextKeySet = new Set(nextCands.map(c => String(c.resource_id || c.node || c.label)));
      const added = nextCands.filter(c => !prevKeySet.has(String(c.resource_id || c.node || c.label)));
      const removed = prevCands.filter(c => !nextKeySet.has(String(c.resource_id || c.node || c.label)));
      const nextHwProfile = String(rawInput.hardware_profile || '').trim() || summarizeCandidateResources(nextCands);
      const reason = String(rawInput.reason || '按需调整候选算力池').trim().slice(0, 300);
      const hist = Array.isArray(workflow.resource_history_json) ? workflow.resource_history_json : [];
      const nextHist = [
        ...hist.slice(-24),
        {
          at: new Date().toISOString(),
          actor_id: actor.id,
          kind: 'candidate_pool_updated',
          reason,
          count_before: prevCands.length,
          count_after: nextCands.length,
          added: added.map(c => c.label || c.node),
          removed: removed.map(c => c.label || c.node),
        },
      ];
      const nextWf = await one(
        `UPDATE tuning_workflows
         SET candidate_resources_json=$2, hardware_profile=$3, resource_history_json=$4, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [workflowId, JSON.stringify(nextCands), nextHwProfile, JSON.stringify(nextHist)],
        cx,
      );
      await emitTuningEvent(
        cx,
        nextWf,
        actor.id,
        'lead',
        'candidate_resources_updated',
        `候选算力池已调整为 ${nextCands.length} 台（新增 ${added.length} 台，移出 ${removed.length} 台 · 不影响当前目标 v${workflow.objective_version} 与既有实验成绩）`,
        {
          reason,
          count_before: prevCands.length,
          count_after: nextCands.length,
          added: added.map(c => ({ label: c.label, node: c.node, chip: c.chip || '' })),
          removed: removed.map(c => ({ label: c.label, node: c.node, chip: c.chip || '' })),
        },
      );
      if (nextWf.status === 'running' && (added.length > 0 || removed.length > 0)) {
        const leadBr = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key='lead'`, [workflowId], cx);
        if (leadBr && ['running', 'idle', 'waiting_answer'].includes(leadBr.status)) {
          const notePrompt = [
            `[AM·TASK-${workflow.task_number} · 候选算力池热更新通知（不影响既有目标与成绩）]`,
            `操作者 @${actor.id} 已将候选算力池调整为 ${nextCands.length} 台（${nextHwProfile}；原因：${reason}）。`,
            added.length ? `- 新增候选节点 (${added.length})：${added.slice(0, 12).map(c => `${c.label}${c.chip ? `(${c.chip})` : ''}`).join('、')}${added.length > 12 ? ' 等' : ''}` : '',
            removed.length ? `- 移出候选节点 (${removed.length})：${removed.slice(0, 12).map(c => `${c.label}${c.chip ? `(${c.chip})` : ''}`).join('、')}${removed.length > 12 ? ' 等' : ''}` : '',
            '最新 SSH 算力凭据将自动同步至 `.am-compute/`，请后续切机或分裂并行任务时严格按更新后的候选池择优调度，无需打断正在进行的有效实测。',
          ].filter(Boolean).join('\n');
          await enqueueDispatch(cx, nextWf, workflow.task_number, leadBr, 'wakeup_branch', {
            dsh_prompt: notePrompt,
            prompt: notePrompt,
            run_label: '候选算力池热更新通知',
            dedupe_suffix: `candpool-${Date.now().toString(36)}`,
          });
        }
      }
      return {
        workflow: nextWf,
        added_count: added.length,
        removed_count: removed.length,
        __postSyncComputeEnv: { workflowId, branchKey: null, force: true },
      };
    }

    if (action === 'request_overall_report') {
      ensure(workflow.status !== 'paused', 'WORKFLOW_PAUSED', '工作流已暂停，请恢复运行后再请求主控刷新整体进展报告', 409);
      const leadBr = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key='lead'`, [workflowId], cx);
      ensure(leadBr, 'NOT_FOUND', '未找到主控分支 lead', 404);
      const reportPrompt = [
        `[AM·TASK-${workflow.task_number} · 请主控生成最新「整体进展汇报」报告]`,
        `用户正在「整体进展汇报」页查看面向目标 v${workflow.objective_version} 测试口径的最新完整报告。`,
        `请主控立即调用 \`tuning_status(workflow_id="${workflowId}")\` 汇总各分支截至此刻的全部实测里程碑，然后调用 \`tuning_report_milestone(workflow_id="${workflowId}", branch_key="lead", summary="<完整Markdown报告>")\` 发布一份干净、完整、有描述有数字的总体进展报告：`,
        '1. **按任务目标测试口径**用 Markdown 表格给出全档位/全指标当前最优实测 vs 目标/对照基线数值、相对基线与上一轮的变化量及达标状态；',
        '2. **距离总目标差距**（已达标项 + 剩余缺口的具体数值）；',
        '3. **核心根因与当前算力机位/复现证据路径**；',
        '4. **下一步计划与风险**。',
        '（注意：不要只发简短答复，直接调用 `tuning_report_milestone` 提交完整结构化报告，且不要打断子分支正在跑的实验。）',
      ].join('\n');
      const disp = await enqueueDispatch(cx, workflow, workflow.task_number, leadBr, 'dsh_turn', {
        dsh_prompt: reportPrompt,
        prompt: reportPrompt,
        run_label: '生成最新整体进展报告',
        dedupe_suffix: `overallrep-${Date.now().toString(36)}`,
      });
      return { workflow, dispatch: disp };
    }

    if (action === 'update_orchestration_rules') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已验收结项，不可修改主控执行规则', 409);
      const canEditRules = actor.id === workflow.created_by || ['owner', 'admin'].includes(actor.role);
      ensure(canEditRules, 'FORBIDDEN', '仅任务发起人或管理员可修改主控协作与落盘规则', 403);
      const prevObj = workflow.objective_json && typeof workflow.objective_json === 'object' ? workflow.objective_json : {};
      const curResolved = resolveWorkflowRules(workflow, workflow.task_number);
      const nextRulesText = z.string().trim().min(10, '规则内容不能过短').max(16000).parse(String(rawInput.orchestration_rules || ''));
      const rawRootIn = rawInput.remote_storage_root !== undefined ? String(rawInput.remote_storage_root || '').trim() : curResolved.storage_root;
      const cleanRoot = (rawRootIn || curResolved.default_storage_root).replace(/<任务号>/g, String(workflow.task_number)).replace(/\/+$/, '');
      ensure(!cleanRoot.includes('..') && cleanRoot.startsWith('/'), 'INVALID_STORAGE_ROOT', '远端落盘根目录必须为合法绝对路径且不得包含 ..', 400);
      const note = String(rawInput.note || '用户更新主控默认协作、算力调度与落盘规则').trim().slice(0, 400);
      const nextRulesVer = Number(prevObj.orchestration_rules_version || (prevObj.orchestration_rules ? 1 : 0)) + 1;
      const nowIso = new Date().toISOString();
      const nextObjJson = {
        ...prevObj,
        orchestration_rules: nextRulesText.replace(/<任务号>/g, String(workflow.task_number)),
        orchestration_rules_version: nextRulesVer,
        orchestration_rules_updated_at: nowIso,
        remote_storage_root: cleanRoot,
      };
      const nextWf = await one(
        `UPDATE tuning_workflows SET objective_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [workflowId, JSON.stringify(nextObjJson)],
        cx,
      );
      const leadBr = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND role='master' ORDER BY id LIMIT 1 FOR UPDATE`, [workflowId], cx);
      const activeWorkers = await many(
        `SELECT branch_key, title, status, assignee_member_id FROM tuning_branches WHERE workflow_id=$1 AND role <> 'master' AND status IN ('running','idle','waiting_answer') ORDER BY branch_key`,
        [workflowId],
        cx,
      );
      const notifyLead = rawInput.notify_lead !== false;
      let leadNotification = 'skipped';
      let notifyDispatch = null;
      if (leadBr && notifyLead) {
        if (workflow.status === 'running' && ['idle', 'running', 'waiting_answer'].includes(leadBr.status)) {
          const resetLeadRt = { ...(leadBr.runtime_context_json || {}), consecutive_no_progress_pulses: 0 };
          delete resetLeadRt.auto_escalated_at;
          delete resetLeadRt.auto_escalated_wait_id;
          await cx.query(`UPDATE tuning_branches SET runtime_context_json=$2, updated_at=now() WHERE id=$1`, [leadBr.id, JSON.stringify(resetLeadRt)]);
          const workerHint = activeWorkers.length
            ? activeWorkers.map(w => `${w.branch_key}(${w.status}${w.assignee_member_id ? ` @${w.assignee_member_id}` : ''})`).join('、')
            : '暂无活跃子任务';
          const rulesPrompt = [
            `[AM·TASK-${workflow.task_number} · 主控规则热更新通知 (r${nextRulesVer}) — 严禁打断运行中子任务]`,
            `更新人：@${actor.id} | 变更说明：${note}`,
            `远端算力机统一落盘根目录：${cleanRoot}/`,
            `当前活跃子任务：${workerHint}`,
            '【执行要求】',
            '1. 请主控 `lead` 立即生效下方最新规则，后续所有算力选机、切机、数据落盘、并行分裂与 A2A 仲裁均按此版本执行。',
            '2. **切勿强停或打断当前正在执行中的子任务实验！** 请在不打断子任务的前提下，通过非打断消息方式（调用 `tuning_dispatch_branch` 排队下发规则变更通知，或在子任务本轮回执/提问时附带同步）将新规则与统一落盘目录告知各活跃子任务。',
            `--- 最新主控协作、算力调度与落盘规则 (r${nextRulesVer}) ---`,
            nextObjJson.orchestration_rules,
          ].join('\n');
          notifyDispatch = await enqueueDispatch(cx, nextWf, workflow.task_number, leadBr, 'dsh_turn', {
            run_label: `主控规则热更新通知 (r${nextRulesVer})`,
            prompt: rulesPrompt,
            dsh_prompt: rulesPrompt,
            steer_now: false,
            non_interrupting_rule_update: true,
            rules_version: nextRulesVer,
            dedupe_suffix: `rules-r${nextRulesVer}-${Date.now()}`,
          });
          leadNotification = 'dispatched_non_interrupting';
        } else if (workflow.status === 'paused') {
          const nextLeadRt = { ...(leadBr.runtime_context_json || {}), pending_rules_sync_version: nextRulesVer };
          await cx.query(`UPDATE tuning_branches SET runtime_context_json=$2, updated_at=now() WHERE id=$1`, [leadBr.id, JSON.stringify(nextLeadRt)]);
          leadNotification = 'queued_for_resume';
        }
      }
      await emitTuningEvent(
        cx,
        nextWf,
        actor.id,
        'lead',
        'orchestration_rules_updated',
        `主控协作与落盘规则已更新至 r${nextRulesVer}（${leadNotification === 'dispatched_non_interrupting' ? '已非打断通知主控同步子任务' : leadNotification === 'queued_for_resume' ? '暂停态已登记，恢复运行时自动通知主控' : '仅保存规则'}）`,
        {
          version: nextRulesVer,
          remote_storage_root: cleanRoot,
          reason: note,
          summary: nextObjJson.orchestration_rules.slice(0, 600),
          lead_notification: leadNotification,
          dispatch_id: notifyDispatch?.id || null,
        },
      );
      return {
        workflow: nextWf,
        orchestration_rules_version: nextRulesVer,
        remote_storage_root: cleanRoot,
        lead_notification: leadNotification,
        dispatch: notifyDispatch,
      };
    }

    if (action === 'waive_accept') {
      // G05 & F06: REQUIRE expected_objective_version on every waiver write (400 if omitted, 409 if stale)!
      ensure(rawInput.expected_objective_version != null, 'EXPECTED_VERSION_REQUIRED', '登记人工豁免必须携带目标版本号 expected_objective_version，以防跨版本误授权', 400);
      const expV = z.number().int().positive().parse(Number(rawInput.expected_objective_version));
      ensure(
        expV === Number(workflow.objective_version),
        'OBJECTIVE_VERSION_CONFLICT',
        `目标已变更为 v${workflow.objective_version}，当前豁免表单仅授权 v${expV}，已拦截跨版本误用；请重新核对新目标条款后再登记豁免`,
        409,
        { current_version: workflow.objective_version, current_objective: workflow.objective_json },
      );
      const reason = String(rawInput.reason || '').trim();
      ensure(reason.length >= 4, 'REASON_REQUIRED', '人工豁免必须由操作者明确填写原因（至少 4 个字符）', 400);
      const rawCriteria = Array.isArray(rawInput.criteria) ? rawInput.criteria.map(v => String(v || '').trim()).filter(v => v.length >= 2) : [];
      ensure(rawCriteria.length >= 1, 'CRITERIA_REQUIRED', '人工豁免必须明确填写至少一项豁免条款（至少 2 个字符）', 400);
      const evalAtWaive = evaluateGoalMet(workflow.objective_json, workflow.current_best_json, workflow.objective_version);
      // H07 & I07: Single authoritative server-side acceptance eligibility count & facts fingerprint — REQUIRE expected_verified_count!
      const elig = await computeAcceptanceEligibility(cx, workflowId, workflow.objective_version);
      ensure(
        rawInput.expected_verified_count != null,
        'EXPECTED_VERIFIED_COUNT_REQUIRED',
        '登记人工豁免必须携带操作者确认时看到的验收有效实测数 expected_verified_count，以防核对事实变化后盲目授权',
        400,
      );
      ensure(
        Number(rawInput.expected_verified_count) === elig.verified_count,
        'ELIGIBILITY_CHANGED',
        `当前目标 v${workflow.objective_version} 的验收有效实测数已变更为 ${elig.verified_count} 条（表单确认时为 ${rawInput.expected_verified_count} 条），请重新核对并再次勾选确认`,
        409,
        { acceptance_eligibility: elig },
      );
      if (rawInput.expected_eligibility_fingerprint != null) {
        ensure(
          String(rawInput.expected_eligibility_fingerprint) === elig.eligibility_fingerprint,
          'ELIGIBILITY_CHANGED',
          `当前目标 v${workflow.objective_version} 的实验候选或核验事实已发生变化，请重新核对最新实验后再勾选确认豁免`,
          409,
          { acceptance_eligibility: elig },
        );
      }
      // M03 & M07 & A02: Explicit boolean authorization ONLY for waive_closeout + bind strictly to current candidate!
      const waiveCloseout = parseStrictBoolean(rawInput.waive_closeout, 'waive_closeout') === true;
      const liveBestAtWaive = (await recomputeCurrentBest(cx, workflowId, workflow.objective_version, workflow.objective_json)) || {};
      const waiver = {
        waived_by: actor.id,
        reason,
        criteria: rawCriteria,
        objective_version: workflow.objective_version,
        candidate_experiment_id: liveBestAtWaive?.experiment_id ? String(liveBestAtWaive.experiment_id) : null,
        candidate_run_label: liveBestAtWaive?.run_label || null,
        candidate_metrics: liveBestAtWaive?.experiment_id ? {
          ttft_ms: liveBestAtWaive.ttft_ms ?? null,
          tpot_ms: liveBestAtWaive.tpot_ms ?? null,
          throughput_tps: liveBestAtWaive.throughput_tps ?? null,
        } : null,
        verified_experiments_count: elig.verified_count,
        exploratory_experiments_count: elig.exploratory_count,
        eligibility_fingerprint: elig.eligibility_fingerprint,
        unmet_reasons_at_waiver: evalAtWaive.reasons,
        waive_closeout: waiveCloseout,
        waived_at: new Date().toISOString(),
      };
      const nextWf = await one(
        `UPDATE tuning_workflows SET waiver_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [workflowId, JSON.stringify(waiver)],
        cx,
      );
      await emitTuningEvent(cx, nextWf, actor.id, 'lead', 'waiver_recorded', `人工豁免已登记 (${actor.id} · v${workflow.objective_version} · 验收有效实验 ${waiver.verified_experiments_count} 条${waiveCloseout ? ' · 含收尾豁免' : ''}): ${reason}`, waiver);
      return { workflow: nextWf, waiver, acceptance_eligibility: elig };
    }

    // Shared transactional helper for submit_delivery & complete_closeout(auto_submit_delivery: true)
    const submitDeliveryTx = async (wfCur, submitInput) => {
      const replaceSubmission = submitInput.replace_submission === true;
      if (wfCur.status === 'waiting_review' && wfCur.delivery_review_json?.submission_id && !replaceSubmission) {
        return { workflow: wfCur, delivery: wfCur.delivery_review_json, idempotent: true };
      }
      if (replaceSubmission) {
        ensure(
          wfCur.status === 'waiting_review' && Boolean(wfCur.delivery_review_json?.submission_id),
          'DELIVERY_SUBMISSION_CONFLICT',
          '当前工作流已不在待独立审核状态（原送审单已撤回、退回或结项），替换送审请求已失效，禁止自动转为新建送审',
          409,
        );
        ensure(
          submitInput.expected_submission_id != null && String(submitInput.expected_submission_id).trim().length > 0,
          'EXPECTED_SUBMISSION_ID_REQUIRED',
          '替换待审送审单必须携带原送审单号 expected_submission_id，以防覆盖他人刚刚提交的新单',
          400,
        );
        ensure(
          String(submitInput.expected_submission_id) === String(wfCur.delivery_review_json.submission_id),
          'DELIVERY_SUBMISSION_CONFLICT',
          `原送审单已变更（当前最新为 #${String(wfCur.delivery_review_json.submission_id).slice(0, 8)}），已拦截过期替换请求`,
          409,
        );
        if (submitInput.expected_objective_version != null) {
          ensure(
            Number(submitInput.expected_objective_version) === Number(wfCur.objective_version),
            'OBJECTIVE_VERSION_CONFLICT',
            `目标已变更为 v${wfCur.objective_version}，旧目标 v${submitInput.expected_objective_version} 的替换请求已失效`,
            409,
          );
        }
      }
      assertWorkflowExecutable(wfCur, null, '提交验收', { allowWaitingReview: replaceSubmission });
      // H05 & G02 & A02: ALWAYS recompute deterministic optimal feasible candidate & eligibility fingerprint before checking waiver/closeout!
      const bestForSubmit = (await recomputeCurrentBest(cx, workflowId, wfCur.objective_version, wfCur.objective_json)) || {};
      const eligSubmit = await computeAcceptanceEligibility(cx, workflowId, wfCur.objective_version);
      const evalRes = evaluateGoalMet(wfCur.objective_json, bestForSubmit, wfCur.objective_version);
      const hasValidWaiver = isWaiverValidForCandidate(wfCur, bestForSubmit, {
        currentFingerprint: eligSubmit.eligibility_fingerprint,
      });
      ensure(
        evalRes.met || hasValidWaiver,
        'ACCEPTANCE_NOT_MET',
        wfCur.waiver_json && Number(wfCur.waiver_json.objective_version) === Number(wfCur.objective_version) && !hasValidWaiver
          ? `原人工豁免已因最优候选或验收实验事实变化而失效（原豁免候选：${wfCur.waiver_json.candidate_run_label || wfCur.waiver_json.candidate_experiment_id || '无'}，当前候选：${bestForSubmit?.run_label || bestForSubmit?.experiment_id || '无'}），请针对最新候选重新核对并登记豁免`
          : `当前未达到验收目标且无有效人工豁免：${evalRes.reasons.join('；')}`,
        409,
        { reasons: evalRes.reasons, waiver_invalidated: Boolean(wfCur.waiver_json && !hasValidWaiver) },
      );
      // Post-achievement Closeout Flow check (A02): ANY delivery proposing a candidate MUST complete closeout unless waive_closeout === true!
      const coState = evaluateCloseoutState(wfCur, evalRes, bestForSubmit, {
        currentFingerprint: eligSubmit.eligibility_fingerprint,
      });
      ensure(
        coState.package_ready,
        'CLOSEOUT_REQUIRED',
        coState.stale_reason
          ? `交付收尾已失效（${coState.stale_reason}），请针对最新候选重新完成「交付收尾」（准备复现包并核查完整性、独立复现并运行 1–2 轮收益稳定性复测）后再提交闭环`
          : `提交候选交付（目标 v${wfCur.objective_version}）前须完成「交付收尾」流程（复现包准备与完整性检查、独立复现及 1–2 轮收益稳定性复测），或显式勾选「同时豁免交付收尾」；待补项：${coState.missing.slice(0, 3).join('；')}`,
        409,
        { closeout_state: coState },
      );
      const qLeases = await getQuarantinedLeases(cx, workflowId);
      ensure(qLeases.length === 0, 'QUARANTINED_LEASES_EXIST', `存在 ${qLeases.length} 张未核对放卡的隔离卡位，请先完成「核对放卡」后再提交验收`, 409);
      const sLeasesSubmit = await many(`SELECT id FROM tuning_leases WHERE workflow_id=$1 AND state='stopping'`, [workflowId], cx);
      ensure(sLeasesSubmit.length === 0, 'STOP_CONFIRMATION_PENDING', `存在 ${sLeasesSubmit.length} 张停止确认中 (stopping) 卡位，请待停机回执确认释放后再提交验收`, 409);
      // K02 & L05: Reject submit_delivery while any branch still has an active or lost-contact external job (durably quarantine stale jobs)!
      const branchesForSubmit = await many(`SELECT * FROM tuning_branches WHERE workflow_id=$1 FOR UPDATE`, [workflowId], cx);
      const staleExtSubmit = branchesForSubmit.find(wb => inspectExternalJobState(wb).stale);
      if (staleExtSubmit) {
        return persistStaleJobQuarantineTx(cx, wfCur, actor, staleExtSubmit, inspectExternalJobState(staleExtSubmit), '提交验收');
      }
      const liveExtSubmit = branchesForSubmit.filter(wb => inspectExternalJobState(wb).active);
      ensure(
        liveExtSubmit.length === 0,
        'EXTERNAL_JOB_ACTIVE',
        `分支 ${liveExtSubmit.map(wb => `${wb.branch_key}(${inspectExternalJobState(wb).job_id}:${inspectExternalJobState(wb).status})`).join('、')} 尚有未确认停止的外部实验作业，禁止提前送审放卡；请先暂停并等待设备端退出回执`,
        409,
      );
      const formalPending = await many(
        `SELECT branch_key FROM tuning_branches WHERE workflow_id=$1 AND track='track_formal' AND status IN ('running','signed') AND design_ready=false`,
        [workflowId],
        cx,
      );
      ensure(formalPending.length === 0, 'DESIGN_READY_REQUIRED', `正式集成线 ${formalPending.map(b => b.branch_key).join(',')} 尚未通过 DESIGN_READY`, 409);
      // Independent Colleague Oversight Gate: open/acknowledged blocker findings on current objective_version MUST be verified & closed by the colleague overseer before delivery!
      const openBlockers = await many(
        `SELECT id, title, overseer_member_id, target_scope, category, status
         FROM tuning_oversight_findings
         WHERE workflow_id=$1 AND objective_version=$2 AND severity='blocker' AND status IN ('open','acknowledged')
         ORDER BY created_at DESC`,
        [workflowId, wfCur.objective_version],
        cx,
      );
      ensure(
        openBlockers.length === 0,
        'OVERSIGHT_BLOCKER_OPEN',
        `存在 ${openBlockers.length} 项未关闭的独立监管阻断级发现（${openBlockers.map(f => `「${f.title}」by @${f.overseer_member_id}`).slice(0, 2).join('；')}），需整改并由监管同事复核关闭后方可提交验收`,
        409,
        { open_blockers: openBlockers },
      );
      // H-1 / H-2 / H-3 Unified Closeout Oversight Gate (authoritative vN column + busy-queue + strict valid-verdict check!)
      await assertCloseoutOversightClearedTx(cx, wfCur, '提交验收');
      const ovFindingsSnap = await many(
        `SELECT id, overseer_member_id, target_scope, category, severity, title, status, resolved_by, resolved_at
         FROM tuning_oversight_findings WHERE workflow_id=$1 AND objective_version=$2 ORDER BY created_at DESC`,
        [workflowId, wfCur.objective_version],
        cx,
      );
      const summary = String(submitInput.summary || (coState.status === 'completed' ? '已完成目标验收与交付收尾（复现包完整性核查及 1–2 轮独立复现稳态验证），提请独立审核闭环' : '已完成目标验收并整理证据链，提请独立审核签收')).slice(0, 1000);
      const prevSubId = wfCur.status === 'waiting_review' ? (wfCur.delivery_review_json?.submission_id || null) : null;
      const delivery = {
        submission_id: randomUUID(),
        replaced_submission_id: prevSubId,
        submitted_by: actor.id,
        submitted_at: new Date().toISOString(),
        summary,
        goal_met: evalRes.met,
        waived: !evalRes.met && hasValidWaiver,
        closeout_completed: coState.status === 'completed',
        closeout_waived: coState.waived,
        objective_version: wfCur.objective_version,
        // G08 + Closeout + Oversight: Immutable frozen snapshot bound strictly to this submission_id!
        snapshot: {
          objective_version: wfCur.objective_version,
          objective: wfCur.objective_json,
          candidate: bestForSubmit,
          experiment_id: bestForSubmit?.experiment_id ?? null,
          branch_key: bestForSubmit?.branch_key ?? null,
          run_label: bestForSubmit?.run_label ?? null,
          evidence_ref: bestForSubmit?.evidence_ref ?? '',
          waiver: hasValidWaiver ? wfCur.waiver_json : null,
          closeout: coState.status === 'completed' ? wfCur.closeout_json : null,
          closeout_waived: coState.waived,
          oversight_summary: {
            total: ovFindingsSnap.length,
            resolved: ovFindingsSnap.filter(f => f.status === 'resolved').length,
            open_warnings: ovFindingsSnap.filter(f => f.severity === 'warning' && ['open', 'acknowledged'].includes(f.status)).length,
            findings: ovFindingsSnap,
          },
          verified_experiments_count: eligSubmit.verified_count,
          exploratory_experiments_count: eligSubmit.exploratory_count,
          frozen_at: new Date().toISOString(),
        },
      };
      const nextWf = await one(
        `UPDATE tuning_workflows SET status='waiting_review', stage='independent_review', current_best_json=$3, delivery_review_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [workflowId, JSON.stringify(delivery), JSON.stringify(bestForSubmit)],
        cx,
      );
      await cx.query(`UPDATE tasks SET status='in_review', version=version+1, updated_at=now() WHERE id=$1`, [wfCur.task_id]);
      await emitTuningEvent(cx, nextWf, actor.id, 'lead', prevSubId ? 'delivery_replaced' : 'delivery_submitted',
        prevSubId
          ? `已明确替换待审送审单（旧 #${prevSubId.slice(0, 8)} → 新 #${delivery.submission_id.slice(0, 8)} · 目标 v${wfCur.objective_version}，原审核窗口已自动失效）`
          : `已提交独立验收申请并冻结审核快照（提交人: ${actor.id} · 送审单 #${delivery.submission_id.slice(0, 8)}${coState.status === 'completed' ? ` · 含收尾复现包与 ${coState.rounds_count} 轮稳态复测` : ''}）`,
        delivery);
      await syncTuningCheckpointToTaskTx(cx, nextWf, {
        memberId: actor.id,
        branchKey: 'lead',
        stage: '提交独立验收 · lead',
        kind: 'final',
        reportedState: 'waiting_review',
        summary: formatMilestoneCheckpointSummary({
          branchKey: 'lead',
          branchTitle: '主控送审',
          runLabel: `送审单 #${delivery.submission_id.slice(0, 8)} (目标 v${wfCur.objective_version})`,
          summary: `### 📬 已提交独立验收申请并冻结候选快照\n\n- **送审单号**：\`#${delivery.submission_id.slice(0, 8)}\`（目标 v${wfCur.objective_version}）\n- **最优候选**：${bestForSubmit?.run_label || bestForSubmit?.experiment_id || '已冻结'}\n- **交付收尾**：${coState.status === 'completed' ? `已完成独立复现包及 ${coState.rounds_count} 轮稳态复测` : (coState.waived ? '已人工豁免交付收尾' : '待核验')}`,
          metric: bestForSubmit,
          objective: wfCur.objective_json,
          evidenceRef: bestForSubmit?.evidence_ref || '',
        }),
        nextActions: ['等待独立验收审核签收'],
        source: actor.source === 'web' ? 'web' : 'mcp',
      });
      return { workflow: nextWf, delivery, idempotent: false };
    };

    // Post-Achievement Closeout Flow: start_closeout -> update_closeout -> complete_closeout (repro bundle + integrity + 1-2 stability runs)
    if (action === 'start_closeout' || action === 'update_closeout' || action === 'complete_closeout') {
      assertWorkflowExecutable(workflow, null, action === 'complete_closeout' ? '提交交付收尾结果' : '执行交付收尾');
      ensure(rawInput.expected_objective_version != null, 'EXPECTED_VERSION_REQUIRED', '操作交付收尾必须携带目标版本号 expected_objective_version', 400);
      const expV = z.number().int().positive().parse(Number(rawInput.expected_objective_version));
      ensure(
        expV === Number(workflow.objective_version),
        'OBJECTIVE_VERSION_CONFLICT',
        `目标已变更为 v${workflow.objective_version}，基于旧目标 v${expV} 的交付收尾请求已失效`,
        409,
        { current_version: workflow.objective_version },
      );
      const liveBest = (await recomputeCurrentBest(cx, workflowId, workflow.objective_version, workflow.objective_json)) || {};
      const eligCo = await computeAcceptanceEligibility(cx, workflowId, workflow.objective_version);
      const evalCo = evaluateGoalMet(workflow.objective_json, liveBest, workflow.objective_version);
      const hasValidWaiver = isWaiverValidForCandidate(workflow, liveBest, { currentFingerprint: eligCo.eligibility_fingerprint });
      ensure(
        evalCo.met || hasValidWaiver,
        'OBJECTIVE_NOT_MET',
        `当前目标 v${workflow.objective_version} 尚未达到验收标准且无匹配当前候选的有效豁免，需先达标或登记豁免后再进入「交付收尾」流程：${evalCo.reasons.join('；')}`,
        409,
        { reasons: evalCo.reasons },
      );
      const curCandId = liveBest?.experiment_id ? String(liveBest.experiment_id) : null;
      if ((action === 'update_closeout' || action === 'complete_closeout') && curCandId) {
        ensure(
          rawInput.expected_candidate_id != null && String(rawInput.expected_candidate_id).trim() !== '',
          'EXPECTED_CANDIDATE_ID_REQUIRED',
          '提交或更新交付收尾必须携带当前绑定的候选实验 ID (expected_candidate_id)，以防候选切换后错绑旧复现包',
          400,
        );
      }
      if (rawInput.expected_candidate_id != null && String(rawInput.expected_candidate_id).trim() !== '' && curCandId) {
        ensure(
          String(rawInput.expected_candidate_id) === curCandId,
          'CLOSEOUT_CANDIDATE_MISMATCH',
          `当前最优候选已更新为「${liveBest.run_label || curCandId}」，旧候选的收尾提交已拦截，请刷新后针对最新候选重新核验`,
          409,
          { current_candidate_id: curCandId, current_run_label: liveBest.run_label || null },
        );
      }
      // M12: Optimistic concurrency revision check across start_closeout / update_closeout / complete_closeout!
      const prevCoCur = workflow.closeout_json && typeof workflow.closeout_json === 'object' ? workflow.closeout_json : {};
      const curCloseoutRev = Number(prevCoCur.revision || 0);
      const prevCoActiveForCand = Boolean(
        curCloseoutRev > 0
        && prevCoCur.status !== 'invalidated'
        && Number(prevCoCur.objective_version) === Number(workflow.objective_version)
        && (!curCandId || String(prevCoCur.candidate_experiment_id || '') === curCandId),
      );
      if (rawInput.expected_closeout_revision != null) {
        const expRev = z.number().int().min(0).parse(Number(rawInput.expected_closeout_revision));
        ensure(
          expRev === curCloseoutRev,
          'CLOSEOUT_REVISION_CONFLICT',
          `收尾草稿已被其他窗口更新至修订版 rev ${curCloseoutRev}（当前草稿基于 rev ${expRev}），已拦截覆盖；请先载入线上最新版本核对差异`,
          409,
          { current_revision: curCloseoutRev, current_closeout: prevCoCur },
        );
      } else if ((action === 'update_closeout' || action === 'complete_closeout') && prevCoActiveForCand) {
        ensure(
          false,
          'EXPECTED_CLOSEOUT_REVISION_REQUIRED',
          `更新或提交已存在的交付收尾草稿 (rev ${curCloseoutRev}) 必须携带修订号 expected_closeout_revision，以防双窗口并发覆盖`,
          400,
          { current_revision: curCloseoutRev },
        );
      }
      if (liveBest?.branch_key) {
        const srcBr = await one('SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2', [workflowId, liveBest.branch_key], cx);
        if (srcBr) {
          await assertBranchNotQuarantined(cx, workflowId, srcBr, '执行交付收尾');
        }
      }
      const ownerKey = String(rawInput.owner_branch_key || workflow.closeout_json?.owner_branch_key || liveBest?.branch_key || 'lead');
      const ownerBranch = await one('SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2 FOR UPDATE', [workflowId, ownerKey], cx)
        || await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND role='master' LIMIT 1 FOR UPDATE`, [workflowId], cx);
      if (ownerBranch) {
        await assertBranchNotQuarantined(cx, workflowId, ownerBranch, '执行交付收尾');
        await assertBranchNotStopping(cx, workflowId, ownerBranch, '执行交付收尾');
      }

      if (action === 'start_closeout') {
        const nextCo = mergeCloseoutPayload(workflow.closeout_json, { ...rawInput, owner_branch_key: ownerBranch?.branch_key || ownerKey }, workflow, liveBest, actor, { nextStatus: 'in_progress' });
        let dispatched = null;
        let dispatchDeferred = false;
        let pendingWaitsCount = 0;
        let dispatchCapability = null;
        if (rawInput.dispatch_agent === true && ownerBranch) {
          ensure(
            ['idle', 'running', 'waiting_answer'].includes(ownerBranch.status),
            'BRANCH_NOT_EXECUTABLE',
            `负责收尾的分支 ${ownerBranch.branch_key} 当前处于「${ownerBranch.status}」，请先恢复后再派发智能体执行收尾`,
            409,
          );
          const objTxt = `TTFT ≤ ${workflow.objective_json?.ttft_ms ?? '—'}ms / TPOT ≤ ${workflow.objective_json?.tpot_ms ?? '—'}ms / TPS ≥ ${workflow.objective_json?.throughput_tps ?? '—'}`;
          const wfRulesCo = resolveWorkflowRules(workflow, workflow.task_number);
          const closeoutPrompt = [
            `【A2A 自动交付收尾指令（遵循 inference-reproduction 规范 · 严禁让人工手工填表）· TASK-${workflow.task_number} · 目标 v${workflow.objective_version}】`,
            `目标验收标准（${objTxt}）；当前绑定候选：`,
            `- workflow_id: ${workflow.id}`,
            `- expected_objective_version: ${workflow.objective_version}`,
            `- expected_candidate_id: ${curCandId || '无'}`,
            `- expected_closeout_revision: ${Number(nextCo.revision || 0)}`,
            `- run_label: ${liveBest?.run_label || '当前候选'} (来源分支: ${liveBest?.branch_key || ownerBranch.branch_key})`,
            `- 指标: TTFT=${liveBest?.ttft_ms ?? '—'}ms / TPOT=${liveBest?.tpot_ms ?? '—'}ms / TPS=${liveBest?.throughput_tps ?? '—'} tok/s`,
            `- 已有证据索引: ${liveBest?.evidence_ref || '未登记（请直接定位该分支目录产物）'}`,
            `- 统一落盘根目录: ${wfRulesCo.storage_root}/`,
            `- 工作路径: ${ownerBranch.project_path || '当前工作区'}`,
            `【Token 节流范围约束（重要）】严禁遍历无关历史任务目录、严禁递归扫描全仓或重复检索旧实验记录；仅直接读取上述候选证据与脚本完成以下 3 项收尾检查：`,
            `1. 取件与复现包完整性核查：打包调优后的框架镜像/源码提交与补丁/启动与压测脚本，生成 64 位 SHA256 或 SHA256SUMS 并核对接收者可取件与完整性；`,
            `2. 离线复算与干净环境独立复现：按项目评分口径复算原始记录，并在干净环境独立拉起确认成绩与精度可复现；`,
            `3. 1–2 轮收益稳定性复测：在同口径下跑 1–2 轮独立复现并保留逐轮日志引用，确认收益稳定无明显回退；`,
            `完成后直接调用 MCP \`tuning_closeout_complete(workflow_id="${workflow.id}", expected_objective_version=${workflow.objective_version}${curCandId ? `, expected_candidate_id="${curCandId}"` : ''}, expected_closeout_revision=${Number(nextCo.revision || 0)}, repro_package={image_ref, source_ref, launch_cmd_ref, package_path, checksum_sha256, integrity_checked:true, integrity_note}, independent_repro={verified:true, clean_env_note, accuracy_reproduced:true, evidence_ref}, stability_check={runs:[...], conclusion:"<规范 Markdown 收尾总结>"}, summary="<交付成果与复现摘要>")\` 自动回填全部交付件；系统随后将自动触发独立监管 Agent 开展 A2A 对抗验收检查，最终由人工一键审阅验收！`,
          ].join('\n');

          // M02: Separate dedupe per (objective_version, candidate_experiment_id, attempt, request_id) — same request_id deduplicates, new candidate or retry generates fresh dispatch!
          const sameCandAttempt = Number(prevCoCur.objective_version) === Number(workflow.objective_version)
            && String(prevCoCur.candidate_experiment_id || '') === String(curCandId || '')
            && prevCoCur.status !== 'invalidated';
          const reqId = String(rawInput.request_id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
          const isDuplicateReq = Boolean(sameCandAttempt && reqId && prevCoCur.last_dispatch_request_id === reqId);
          const prevAttempt = sameCandAttempt ? Number(prevCoCur.dispatch_attempt || 0) : 0;
          const nextAttempt = isDuplicateReq
            ? Math.max(1, prevAttempt)
            : (rawInput.retry === true || !sameCandAttempt || prevAttempt === 0 || (reqId && reqId !== prevCoCur.last_dispatch_request_id))
              ? (prevAttempt + 1)
              : Math.max(1, prevAttempt);
          nextCo.dispatch_attempt = nextAttempt;
          nextCo.last_dispatch_request_id = reqId || nextCo.last_dispatch_request_id || `a${nextAttempt}`;

          // Supersede any pending closeout dispatches for older candidates on this branch
          await cx.query(
            `UPDATE tuning_dispatches
             SET status='superseded',
                 result_json=COALESCE(result_json, '{}'::jsonb) || $3::jsonb,
                 updated_at=now()
             WHERE workflow_id=$1 AND branch_key=$2 AND status='pending'
               AND (payload_json->'extra'->>'closeout_mode') = 'true'
               AND COALESCE(payload_json->'extra'->>'candidate_experiment_id', '') <> $4`,
            [workflowId, ownerBranch.branch_key, JSON.stringify({ superseded_by_candidate: curCandId, superseded_at: new Date().toISOString() }), String(curCandId || '')],
          );

          const candTag = curCandId ? curCandId.slice(0, 12) : 'nocand';
          const dedupeSuffix = `co-v${workflow.objective_version}-c${candTag}-a${nextAttempt}${reqId ? `-${reqId}` : ''}`;
          const ownerHarness = String(ownerBranch.harness || 'dsh').toLowerCase();
          const isNativeTarget = String(ownerBranch.target_agent_id || workflow.target_agent_id || 'managed-default') !== 'managed-default';
          const canAutoExec = ownerHarness === 'dsh' || isNativeTarget;
          dispatchCapability = canAutoExec ? (ownerHarness === 'dsh' ? 'auto_execute_dsh' : `auto_execute_${ownerHarness}`) : 'bind_only_manual_start';

          // M13: Check open waits on ownerBranch — NEVER overwrite waiting_answer or drop wakeup dependency!
          pendingWaitsCount = Number((await one(
            `SELECT count(*)::int AS cnt FROM tuning_waits WHERE workflow_id=$1 AND from_branch=$2 AND status='open'`,
            [workflowId, ownerBranch.branch_key],
            cx,
          ))?.cnt || 0);

          if (ownerBranch.status === 'waiting_answer' || pendingWaitsCount > 0) {
            dispatchDeferred = true;
            const deferredRt = withFreshSummaryMeta({
              ...(ownerBranch.runtime_context_json || {}),
              pending_closeout_dispatch: {
                objective_version: Number(workflow.objective_version),
                candidate_experiment_id: curCandId,
                candidate_run_label: liveBest?.run_label || '',
                prompt: closeoutPrompt,
                run_label: `交付收尾 · v${workflow.objective_version}`,
                dedupe_suffix: dedupeSuffix,
                attempt: nextAttempt,
                queued_at: new Date().toISOString(),
              },
            }, {
              text: `已登记交付收尾派发（等待 ${pendingWaitsCount} 条未决跨分支答复收齐后自动唤醒执行）`,
              source: 'control:start_closeout_deferred',
              workflow,
              branch: ownerBranch,
            });
            await cx.query(
              `UPDATE tuning_branches SET status='waiting_answer', runtime_context_json=$2, last_summary=$3, updated_at=now() WHERE id=$1`,
              [ownerBranch.id, JSON.stringify(deferredRt), deferredRt.summary_meta.text],
            );
          } else {
            // M01: DSH enters running and executes via extra.dsh_prompt; Codex/AGY stays honestly idle (bind-only,待启动)
            const nextOwnerStatus = canAutoExec ? 'running' : ownerBranch.status;
            const ownerSummary = canAutoExec
              ? `已向 DSH 派发交付收尾执行（目标 v${workflow.objective_version} · 候选 ${liveBest?.run_label || '当前候选'} · 第 ${nextAttempt} 次尝试）：准备复现包并运行 1–2 轮独立复现稳态测试`
              : `已绑定交付收尾指令至 ${ownerHarness.toUpperCase()} 会话（已绑定，待启动 · 目标 v${workflow.objective_version} · 候选 ${liveBest?.run_label || '当前候选'}）`;
            const nextRtOwner = withFreshSummaryMeta(ownerBranch.runtime_context_json, {
              text: ownerSummary,
              source: 'control:start_closeout',
              workflow,
              branch: ownerBranch,
            });
            await cx.query(
              `UPDATE tuning_branches SET status=$4, runtime_context_json=$2, last_summary=$3, updated_at=now() WHERE id=$1`,
              [ownerBranch.id, JSON.stringify(nextRtOwner), ownerSummary, nextOwnerStatus],
            );
            const wfForDisp = { ...workflow, closeout_json: nextCo, stage: 'delivery_closeout', current_best_json: liveBest };
            dispatched = await enqueueDispatch(cx, wfForDisp, workflow.task_number, ownerBranch, 'dsh_turn', {
              dsh_prompt: closeoutPrompt,
              prompt: closeoutPrompt,
              run_label: `交付收尾 · v${workflow.objective_version}`,
              objective_version: workflow.objective_version,
              candidate_experiment_id: curCandId,
              closeout_attempt: nextAttempt,
              closeout_mode: true,
              dispatch_capability: dispatchCapability,
              dedupe_suffix: dedupeSuffix,
            });
          }
        }
        const nextWf = await one(
          `UPDATE tuning_workflows SET closeout_json=$2, stage='delivery_closeout', current_best_json=$3, updated_at=now() WHERE id=$1 RETURNING *`,
          [workflowId, JSON.stringify(nextCo), JSON.stringify(liveBest)],
          cx,
        );
        const closeoutState = evaluateCloseoutState(nextWf, evalCo, liveBest);
        await emitTuningEvent(cx, nextWf, actor.id, ownerBranch?.branch_key || 'lead', 'closeout_started',
          `已启动交付收尾流程（目标 v${workflow.objective_version} · 候选 ${liveBest?.run_label || '当前候选'}${dispatchDeferred ? ` · ${ownerBranch.branch_key} 等待答复中，收尾派发已入队待答复唤醒` : dispatched ? ` · 已派发 ${ownerBranch.branch_key}${dispatchCapability === 'bind_only_manual_start' ? '（已绑定，待启动）' : ''}` : ''}）`,
          { candidate_experiment_id: curCandId, owner_branch_key: ownerBranch?.branch_key || ownerKey, dispatched_id: dispatched?.id || null, dispatch_deferred: dispatchDeferred, dispatch_capability: dispatchCapability });
        return { workflow: nextWf, closeout: nextCo, closeout_state: closeoutState, dispatched, dispatch_deferred: dispatchDeferred, pending_waits: pendingWaitsCount, dispatch_capability: dispatchCapability };
      }

      if (action === 'update_closeout') {
        const nextCo = mergeCloseoutPayload(workflow.closeout_json, { ...rawInput, owner_branch_key: ownerBranch?.branch_key || ownerKey }, workflow, liveBest, actor, { nextStatus: 'in_progress', isComplete: false });
        const nextWf = await one(
          `UPDATE tuning_workflows SET closeout_json=$2, stage='delivery_closeout', current_best_json=$3, updated_at=now() WHERE id=$1 RETURNING *`,
          [workflowId, JSON.stringify(nextCo), JSON.stringify(liveBest)],
          cx,
        );
        const closeoutState = evaluateCloseoutState(nextWf, evalCo, liveBest);
        await emitTuningEvent(cx, nextWf, actor.id, ownerBranch?.branch_key || 'lead', 'closeout_updated',
          `已更新交付收尾进度（rev ${nextCo.revision} · ${closeoutState.completed_steps}/3 项 · 已记录 ${closeoutState.rounds_count} 轮稳态复测）`,
          { revision: nextCo.revision, completed_steps: closeoutState.completed_steps, rounds_count: closeoutState.rounds_count, stable_verdict: closeoutState.stable_verdict });
        return { workflow: nextWf, closeout: nextCo, closeout_state: closeoutState };
      }

      // action === 'complete_closeout'
      if (rawInput.auto_submit_delivery === true) {
        const allCoBranches = await many(`SELECT * FROM tuning_branches WHERE workflow_id=$1 FOR UPDATE`, [workflowId], cx);
        const staleAny = allCoBranches.find(wb => inspectExternalJobState(wb).stale);
        if (staleAny) {
          return persistStaleJobQuarantineTx(cx, workflow, actor, staleAny, inspectExternalJobState(staleAny), '提交交付收尾并送审');
        }
      }
      if (ownerBranch) {
        const extOwner = inspectExternalJobState(ownerBranch);
        if (extOwner.stale) {
          return persistStaleJobQuarantineTx(cx, workflow, actor, ownerBranch, extOwner, '提交交付收尾结果');
        }
        ensure(
          !extOwner.active,
          'EXTERNAL_JOB_ACTIVE',
          `收尾分支 ${ownerBranch.branch_key} 尚有运行中的外部作业 (${extOwner.job_id})，请待复测任务结束回执后再提交收尾结果`,
          409,
        );
      }
      const nextCo = mergeCloseoutPayload(workflow.closeout_json, { ...rawInput, owner_branch_key: ownerBranch?.branch_key || ownerKey }, workflow, liveBest, actor, { nextStatus: 'completed', isComplete: true });
      const checkCo = validateCloseoutCompleteness(nextCo, workflow.objective_json, workflow);
      ensure(
        checkCo.ok,
        'CLOSEOUT_INCOMPLETE',
        `交付收尾尚有未完成项，请补全后再提交收尾结果：${checkCo.missing.join('；')}`,
        400,
        { missing: checkCo.missing },
      );
      if (nextCo.stability_check.computed?.stable_verdict === 'regressed') {
        const confirmedForCurrent = nextCo.stability_check.accept_deviation === true
          && nextCo.stability_check.deviation_confirmed_fingerprint === nextCo.stability_check.stability_fingerprint;
        ensure(
          confirmedForCurrent,
          'CLOSEOUT_REPRO_REGRESSED',
          '独立复现稳态复测存在未达原目标指标的轮次；请排查复现包差异后重测，或在核对当前最差轮指标与偏差说明后勾选「已核查偏差并随收尾报告提交审核」',
          409,
          { computed: nextCo.stability_check.computed, stability_fingerprint: nextCo.stability_check.stability_fingerprint },
        );
      }
      const nextWf = await one(
        `UPDATE tuning_workflows SET closeout_json=$2, stage='delivery_closeout', current_best_json=$3, updated_at=now() WHERE id=$1 RETURNING *`,
        [workflowId, JSON.stringify(nextCo), JSON.stringify(liveBest)],
        cx,
      );
      const closeoutState = evaluateCloseoutState(nextWf, evalCo, liveBest);
      await emitTuningEvent(cx, nextWf, actor.id, ownerBranch?.branch_key || 'lead', 'closeout_completed',
        `交付收尾已完成（rev ${nextCo.revision} · 目标 v${workflow.objective_version} · 复现包完整 · 独立复现已记录 · 稳态复测 ${closeoutState.rounds_count} 轮 [${closeoutState.stable_verdict}]）`,
        {
          revision: nextCo.revision,
          candidate_experiment_id: curCandId,
          package_digest: nextCo.repro_package?.package_digest || '',
          repro_package: nextCo.repro_package,
          independent_repro: nextCo.independent_repro,
          stability_computed: nextCo.stability_check.computed,
          conclusion: nextCo.stability_check.conclusion,
        });
      await syncTuningCheckpointToTaskTx(cx, nextWf, {
        memberId: actor.id,
        branchKey: ownerBranch?.branch_key || 'lead',
        stage: `交付收尾回填 (rev ${nextCo.revision}) · ${ownerBranch?.branch_key || 'lead'}`,
        kind: 'progress',
        reportedState: 'working',
        summary: [
          `### 📦 交付收尾成果已自动回填（目标 v${workflow.objective_version} · rev ${nextCo.revision}）`,
          '',
          `- **镜像**：\`${nextCo.repro_package?.image_ref || '—'}\``,
          `- **源码版本**：\`${nextCo.repro_package?.source_ref || '—'}\``,
          `- **启动与压测脚本**：\`${nextCo.repro_package?.launch_cmd_ref || '—'}\``,
          `- **校验和**：\`${nextCo.repro_package?.checksum_sha256 || '—'}\``,
          ...(nextCo.repro_package?.package_path ? [`- **归档路径**：\`${nextCo.repro_package.package_path}\``] : []),
          `- **独立复现环境**：${nextCo.independent_repro?.clean_env_note || '—'}（证据：\`${nextCo.independent_repro?.evidence_ref || '—'}\`）`,
          `- **收益稳定性复测**：${closeoutState.rounds_count} 轮 · 判定 **${closeoutState.stable_verdict}**`,
          '',
          nextCo.stability_check?.conclusion ? `### 📝 收尾稳定性结论\n\n${nextCo.stability_check.conclusion}` : '',
        ].filter(Boolean).join('\n'),
        nextActions: ['等待独立监管 Agent 完成 A2A 对抗验收核查后，人工一键审阅验收'],
        source: actor.source === 'web' ? 'web' : 'mcp',
      });
      const closeoutReviewToken = randomUUID();
      const closeoutMeta = {
        review_token: closeoutReviewToken,
        objective_version: Number(workflow.objective_version),
        closeout_revision: nextCo.revision,
        candidate_experiment_id: curCandId,
        package_digest: nextCo.repro_package?.package_digest || '',
      };
      const autoOvCloseout = nextWf.status === 'running'
        ? await maybeTriggerAutoOversightTx(cx, { ...nextWf, task_number: workflow.task_number }, actor.id, {
            focus: 'evidence_audit',
            triggerKind: 'closeout_completed',
            triggerKey: `closeout_v${workflow.objective_version}_r${nextCo.revision}`,
            branchKey: ownerBranch?.branch_key || 'lead',
            customNote: `交付收尾已完成（rev ${nextCo.revision}，复现包摘要 ${nextCo.repro_package?.package_digest || '无'}，稳态复测 ${closeoutState.rounds_count} 轮 [${closeoutState.stable_verdict}]），请核查复现包真实性、SHA256 与稳态复测一致性`,
            bypassCooldown: true,
            closeoutMeta,
          })
        : Object.assign([], { dispatched: [], queued: [] });
      const coReviewEntries = {};
      const nowCoOv = new Date().toISOString();
      for (const dItem of (autoOvCloseout.dispatched || [])) {
        coReviewEntries[String(dItem.overseer_id)] = {
          overseer_id: dItem.overseer_id,
          overseer_member_id: dItem.overseer_member_id,
          status: 'in_flight',
          dispatch_id: dItem.dispatch_id,
          updated_at: nowCoOv,
        };
      }
      for (const qItem of (autoOvCloseout.queued || [])) {
        coReviewEntries[String(qItem.overseer_id)] = {
          overseer_id: qItem.overseer_id,
          overseer_member_id: qItem.overseer_member_id,
          status: 'queued',
          dispatch_id: null,
          queue_slot: qItem.slot || null,
          busy_dispatch_id: qItem.busy_dispatch_id || null,
          updated_at: nowCoOv,
        };
      }
      if (prevCoActiveForCand) {
        await carryReviewAssignments(cx, workflowId, prevCoCur.oversight_review, coReviewEntries, nowCoOv);
      }
      let finalWfCo = nextWf;
      let finalCo = nextCo;
      if (Object.keys(coReviewEntries).length > 0) {
        finalCo = {
          ...nextCo,
          oversight_review: {
            ...closeoutMeta,
            required: true,
            reviews: coReviewEntries,
            created_at: nowCoOv,
            updated_at: nowCoOv,
          },
        };
        finalWfCo = await one(
          `UPDATE tuning_workflows SET closeout_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
          [workflowId, JSON.stringify(finalCo)],
          cx,
        );
      }
      const hasPendingOrQueuedOv = Object.keys(coReviewEntries).length > 0;
      const finalState = evaluateCloseoutState(finalWfCo, evalCo, liveBest);
      if (rawInput.auto_submit_delivery === true) {
        if (hasPendingOrQueuedOv) {
          return {
            workflow: finalWfCo,
            closeout: finalCo,
            closeout_state: finalState,
            auto_submit_deferred: true,
            deferred_reason: 'OVERSIGHT_REVIEW_PENDING',
            queued_oversight_reviews: autoOvCloseout.queued || [],
            ...(autoOvCloseout.length ? { __postA2APushes: autoOvCloseout } : {}),
          };
        }
        const subRes = await submitDeliveryTx(finalWfCo, { summary: rawInput.summary || finalCo.summary || '' });
        if (subRes?.__commitError) return subRes;
        return { ...subRes, closeout: finalCo, closeout_state: finalState };
      }
      return {
        workflow: finalWfCo,
        closeout: finalCo,
        closeout_state: finalState,
        queued_oversight_reviews: autoOvCloseout.queued || [],
        ...(autoOvCloseout.length ? { __postA2APushes: autoOvCloseout } : {}),
      };
    }

    if (action === 'submit_delivery') {
      return submitDeliveryTx(workflow, rawInput);
    }

    // G09 & H04 & H05: Explicit transactional withdrawal via unified helper (locks submission_id + objective_version + recomputes best!)
    if (action === 'withdraw_delivery') {
      const reason = String(rawInput.reason || '主动撤回送审单以继续补充调优与验证').slice(0, 400);
      return withdrawPendingDeliveryTx(cx, workflow, actor, {
        reason,
        expectedSubmissionId: rawInput.expected_submission_id,
        expectedObjectiveVersion: rawInput.expected_objective_version,
        branchKey: 'lead',
      });
    }

    // G05 & F14 & G08: REQUIRE submission_id + objective_version on delivery_review; evaluate accepted against frozen snapshot!
    if (action === 'delivery_review') {
      ensure(workflow.status === 'waiting_review' && workflow.delivery_review_json?.submitted_by && workflow.delivery_review_json?.submission_id, 'INVALID_STATE', '当前工作流不在待独立验收状态', 409);
      ensure(
        rawInput.expected_submission_id != null && String(rawInput.expected_submission_id).trim().length > 0,
        'EXPECTED_SUBMISSION_ID_REQUIRED',
        '提交独立审核结论必须携带送审单号 expected_submission_id，以防误审新一轮送审单',
        400,
      );
      ensure(
        rawInput.expected_objective_version != null,
        'EXPECTED_VERSION_REQUIRED',
        '提交独立审核结论必须携带目标版本号 expected_objective_version',
        400,
      );
      ensure(
        String(rawInput.expected_submission_id) === String(workflow.delivery_review_json.submission_id || ''),
        'DELIVERY_SUBMISSION_CONFLICT',
        `该送审单已过期（当前最新送审单为 #${String(workflow.delivery_review_json.submission_id || '').slice(0, 8)} · 目标 v${workflow.delivery_review_json.objective_version}），已拦截旧审核窗口操作；请刷新加载最新送审单后再审核`,
        409,
        { current_submission_id: workflow.delivery_review_json.submission_id, current_objective_version: workflow.objective_version },
      );
      ensure(
        Number(rawInput.expected_objective_version) === Number(workflow.objective_version),
        'OBJECTIVE_VERSION_CONFLICT',
        `当前送审目标已变更为 v${workflow.objective_version}（审核草稿基于 v${rawInput.expected_objective_version}），已拦截旧审核提交`,
        409,
      );
      ensure(
        actor.id !== workflow.delivery_review_json.submitted_by,
        'SELF_REVIEW_FORBIDDEN',
        `独立验收禁止提交人自审（提交人=${workflow.delivery_review_json.submitted_by}，当前审核人=${actor.id}），请由其他审核成员签收`,
        403,
      );
      const decision = z.enum(['accepted', 'changes_requested', 'rejected']).parse(rawInput.decision);
      const note = String(rawInput.note || '').trim();
      ensure(note.length >= 2, 'NOTE_REQUIRED', '请填写验收意见', 400);
      const frozenSnapshot = workflow.delivery_review_json.snapshot || null;
      const candidateToAudit = frozenSnapshot?.candidate ?? workflow.current_best_json;
      // L10 & A02: Audit strictly against the FROZEN submission snapshot's waiver bound to this candidate!
      const frozenWaiver = (frozenSnapshot?.waiver && isWaiverValidForCandidate(workflow, candidateToAudit, { waiverOverride: frozenSnapshot.waiver }))
        ? frozenSnapshot.waiver
        : null;
      const hasFrozenWaiver = Boolean(frozenWaiver);
      if (decision === 'accepted') {
        const evalRes = evaluateGoalMet(workflow.objective_json, candidateToAudit, workflow.objective_version);
        ensure(
          evalRes.met || hasFrozenWaiver,
          'ACCEPTANCE_NOT_MET',
          workflow.waiver_json && !hasFrozenWaiver
            ? `送审单 #${String(workflow.delivery_review_json.submission_id || '').slice(0, 8)} 冻结时未包含匹配当前候选的有效人工豁免；请先撤回或替换送审单再由审核人复审`
            : `当前送审快照 v${workflow.objective_version} 尚无有效达标成绩且送审单未附带匹配当前候选的人工豁免，禁止签收：${evalRes.reasons.join('；')}`,
          409,
        );
        // A02: ANY accepted delivery carrying a candidate (whether KPI-met OR KPI-waived!) MUST carry a frozen completed closeout record OR explicit waive_closeout===true!
        if (evalRes.met || Boolean(candidateToAudit?.experiment_id)) {
          const frozenCoState = evaluateCloseoutState(workflow, evalRes, candidateToAudit, { useFrozenSnapshot: true });
          const frozenHasCloseoutWaiver = Boolean(hasFrozenWaiver && frozenWaiver.waive_closeout === true);
          ensure(
            frozenCoState.status === 'completed' || frozenHasCloseoutWaiver,
            'CLOSEOUT_REQUIRED',
            '送审单冻结快照未包含已完成的交付收尾结果（复现包完整性及 1–2 轮独立复现稳态验证）且未显式附带收尾豁免 (waive_closeout=true)，禁止直接签收闭环',
            409,
            { closeout_state: frozenCoState },
          );
        }
        // A01: Live transactional check for open/acknowledged oversight blockers AND in-flight closeout oversight reviews!
        const liveOpenBlockers = await many(
          `SELECT id, title, overseer_member_id, target_scope, category, status
           FROM tuning_oversight_findings
           WHERE workflow_id=$1 AND objective_version=$2 AND severity='blocker' AND status IN ('open','acknowledged')
           ORDER BY created_at DESC`,
          [workflowId, workflow.objective_version],
          cx,
        );
        ensure(
          liveOpenBlockers.length === 0,
          'OVERSIGHT_BLOCKER_OPEN',
          `存在 ${liveOpenBlockers.length} 项未闭环的独立监管阻断级发现（${liveOpenBlockers.map(f => `「${f.title}」by @${f.overseer_member_id}`).slice(0, 2).join('；')}），严禁在阻断未关闭前签收结项`,
          409,
          { open_blockers: liveOpenBlockers },
        );
        // H-1 / H-2 / H-3 Unified Closeout Oversight Gate on final sign-off!
        await assertCloseoutOversightClearedTx(cx, workflow, '结项签收');
        const qLeases = await getQuarantinedLeases(cx, workflowId);
        ensure(qLeases.length === 0, 'QUARANTINED_LEASES_EXIST', `存在 ${qLeases.length} 张未核对放卡的隔离卡位，禁止结项签收`, 409);
        const sLeases = await many(`SELECT id FROM tuning_leases WHERE workflow_id=$1 AND state='stopping'`, [workflowId], cx);
        ensure(sLeases.length === 0, 'STOP_CONFIRMATION_PENDING', `存在 ${sLeases.length} 张停止确认中卡位，请待停机确认后再签收`, 409);
        // K02 & L05: NEVER sign off and release leases while any branch still has an active or lost-contact external job!
        const allReviewBranches = await many(`SELECT * FROM tuning_branches WHERE workflow_id=$1 FOR UPDATE`, [workflowId], cx);
        const staleExtReview = allReviewBranches.find(wb => inspectExternalJobState(wb).stale);
        if (staleExtReview) {
          return persistStaleJobQuarantineTx(cx, workflow, actor, staleExtReview, inspectExternalJobState(staleExtReview), '结项签收');
        }
        const liveExtReview = allReviewBranches.filter(wb => inspectExternalJobState(wb).active);
        ensure(
          liveExtReview.length === 0,
          'EXTERNAL_JOB_ACTIVE',
          `分支 ${liveExtReview.map(wb => `${wb.branch_key}(${inspectExternalJobState(wb).job_id}:${inspectExternalJobState(wb).status})`).join('、')} 尚有未确认停止的外部实验作业，禁止结项直接放卡；请先停止并确认设备端退出回执后再签收`,
          409,
        );
        // I03 & K01 & L10: Whenever a submission proposes adopting an experiment (experiment_id / branch_key present),
        // ALWAYS verify source branch & live eligibility — a KPI threshold waiver NEVER authorizes adopting a quarantined or disqualified experiment!
        if (candidateToAudit?.experiment_id || candidateToAudit?.branch_key) {
          const srcBr = candidateToAudit.branch_key
            ? await one('SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2', [workflowId, candidateToAudit.branch_key], cx)
            : null;
          ensure(
            srcBr && srcBr.status !== 'quarantined' && srcBr.status !== 'queued' && !(srcBr.track === 'track_formal' && !srcBr.design_ready) && srcBr.runtime_context_json?.never_started !== true,
            'SOURCE_BRANCH_DISQUALIFIED',
            `送审候选来源分支 ${candidateToAudit.branch_key} 当前状态为「${srcBr?.status || '缺失'}」（或未通过准入），已失去有效验收资格，禁止通过原单或阈值豁免直接采纳结项；请先核对恢复或撤回/替换送审单`,
            409,
          );
          const liveEligibleRows = await fetchEligibleExperiments(cx, workflowId, workflow.objective_version);
          ensure(
            liveEligibleRows.length > 0 && (!candidateToAudit.experiment_id || liveEligibleRows.some(r => String(r.id) === String(candidateToAudit.experiment_id))),
            'NO_VERIFIED_CANDIDATES',
            `当前送审候选在目标 v${workflow.objective_version} 下已不具备正式验收资格（例如来源已隔离、属于快速探索或精度未过），禁止采纳签收；如需零实测人工豁免结项请先撤回/替换送审单`,
            409,
          );
        }
      }
      const isZeroExpWaivedClose = decision === 'accepted' && !candidateToAudit?.experiment_id && hasFrozenWaiver;
      const reviewRecord = {
        ...workflow.delivery_review_json,
        reviewed_by: actor.id,
        decision,
        note,
        waived_close: isZeroExpWaivedClose,
        reviewed_at: new Date().toISOString(),
      };
      const nextStatus = decision === 'accepted' ? 'completed' : 'running';
      // I03 & L10: Zero-experiment waived close never carries a disqualified candidate; rejection recomputes fresh!
      const refreshedBest = decision === 'accepted'
        ? (isZeroExpWaivedClose ? {} : candidateToAudit)
        : ((await recomputeCurrentBest(cx, workflowId, workflow.objective_version, workflow.objective_json)) || {});
      const eligibleAfterReview = decision === 'accepted' ? [] : await fetchEligibleExperiments(cx, workflowId, workflow.objective_version);
      const nextStage = decision === 'accepted'
        ? 'completed'
        : computeAuthoritativeRunningStage(eligibleAfterReview, workflow.objective_json, workflow.objective_version);
      const nextWf = await one(
        `UPDATE tuning_workflows SET status=$2, stage=$3, delivery_review_json=$4, current_best_json=$5, updated_at=now() WHERE id=$1 RETURNING *`,
        [workflowId, nextStatus, nextStage, JSON.stringify(reviewRecord), JSON.stringify(refreshedBest || {})],
        cx,
      );
      if (decision === 'accepted') {
        await supersedeExecutionDispatches(cx, workflowId);
        const releasedDone = await many(`UPDATE tuning_leases SET state='released', updated_at=now() WHERE workflow_id=$1 AND state='active' RETURNING *`, [workflowId], cx);
        if (releasedDone.length) {
          await appendResourceHistory(cx, workflowId, {
            action: 'release_on_complete',
            branch_key: 'all',
            server: releasedDone[0].server_id,
            dies: releasedDone.map(l => l.die_id),
            note: `任务独立验收结项，自动释放全部 ${releasedDone.length} 张共享算力卡位（仅登记历史）`,
          });
        }
        // J04 & L10: Mark ONLY a verified, non-disqualified frozen snapshot's experiment_id as accepted=true (NEVER adopt on zero-exp waived close!)
        await cx.query(`UPDATE tuning_experiments SET accepted=false WHERE workflow_id=$1`, [workflowId]);
        const adoptedExpId = isZeroExpWaivedClose ? null : (frozenSnapshot?.experiment_id ?? candidateToAudit?.experiment_id ?? null);
        if (adoptedExpId) {
          await cx.query(`UPDATE tuning_experiments SET accepted=true WHERE workflow_id=$1 AND id=$2`, [workflowId, adoptedExpId]);
        }
        // J04 & J08: Close lead's handoff_close step & convert ANY lingering 'running' step on ANY branch to 'skipped' (NEVER leave 'running' after sign-off!), and refresh lead's summary!
        const allWBranches = await many(`SELECT * FROM tuning_branches WHERE workflow_id=$1`, [workflowId], cx);
        const nowIso = new Date().toISOString();
        const leadCloseSummary = `独立验收已签收 (${actor.id} · v${workflow.objective_version})：${note}${frozenSnapshot?.run_label ? ` · 采纳候选：${frozenSnapshot.run_label}` : ''}`.slice(0, 1800);
        for (const wb of allWBranches) {
          let steps = Array.isArray(wb.step_flow_json) ? wb.step_flow_json.map(s => ({ ...s })) : [];
          let changed = false;
          if (wb.role === 'master') {
            steps = steps.map(s => {
              if (s.status === 'running' && s.id !== 'handoff_close') {
                changed = true;
                return { ...s, status: 'skipped', skip_reason: '工作流已独立验收签收，本步骤未单独回执完成', updated_at: nowIso };
              }
              return s;
            });
            steps = advanceStepFlow(steps, wb, {
              stepId: 'handoff_close',
              status: 'done',
              evidence: `独立验收已签收 (${actor.id} · 送审单 #${String(reviewRecord.submission_id || '').slice(0, 8)}): ${note}`,
              objectiveVersion: workflow.objective_version,
              source: 'control:delivery_review',
              eventId: reviewRecord.submission_id || 'delivery_review',
            });
            changed = true;
          } else {
            steps = steps.map(s => {
              if (s.status === 'running') {
                changed = true;
                return { ...s, status: 'skipped', skip_reason: '工作流已独立验收签收，未收到该步骤单独完成回执', updated_at: nowIso };
              }
              return s;
            });
          }
          // A11: Unstarted / queued / non-design-ready branches MUST be marked 'cancelled' (skipped_unstarted_on_signoff), NEVER 'completed'!
          const isUnstartedBranch = wb.role !== 'master' && (
            wb.status === 'queued'
            || wb.runtime_context_json?.never_started === true
            || (wb.track === 'track_formal' && !wb.design_ready && !wb.session_id)
          );
          const nextBranchSt = isUnstartedBranch
            ? 'cancelled'
            : (['running', 'idle', 'signed', 'paused', 'paused_guardrail', 'queued', 'waiting_answer'].includes(wb.status)
              ? 'completed'
              : wb.status);
          const unstartedSkipSummary = '未启动（主任务已独立验收签收结项，本分支自动跳过）';
          const nextRt = {
            ...(wb.runtime_context_json || {}),
            ...(isUnstartedBranch
              ? {
                  cancel_reason: 'skipped_unstarted_on_signoff',
                  summary_meta: { text: unstartedSkipSummary, source: 'control:delivery_review', id: reviewRecord.submission_id || `skip_${randomUUID().slice(0, 8)}`, objective_version: Number(workflow.objective_version), branch_epoch: Number(wb.epoch), stage: 'completed', at: nowIso },
                }
              : {}),
            ...(wb.role === 'master'
              ? { summary_meta: { text: leadCloseSummary, source: 'control:delivery_review', id: reviewRecord.submission_id || `accepted_${randomUUID().slice(0, 8)}`, objective_version: Number(workflow.objective_version), branch_epoch: Number(wb.epoch), stage: 'completed', at: nowIso } }
              : {}),
          };
          const updateSummaryFlag = wb.role === 'master' || isUnstartedBranch;
          const updateSummaryText = wb.role === 'master' ? leadCloseSummary : unstartedSkipSummary;
          await cx.query(
            `UPDATE tuning_branches
             SET status=$2, current_resource_node=NULL, guardrail_review_pending=false,
                 step_flow_json=CASE WHEN $3 THEN $4::jsonb ELSE step_flow_json END,
                 runtime_context_json=$5,
                 last_summary=CASE WHEN $6 THEN $7 ELSE last_summary END,
                 updated_at=now()
             WHERE id=$1`,
            [wb.id, nextBranchSt, changed, JSON.stringify(steps), JSON.stringify(nextRt), updateSummaryFlag, updateSummaryText],
          );
        }
        await cx.query(`UPDATE tasks SET status='done', version=version+1, updated_at=now() WHERE id=$1`, [workflow.task_id]);
      } else {
        await cx.query(`UPDATE tasks SET status='in_progress', version=version+1, updated_at=now() WHERE id=$1`, [workflow.task_id]);
      }
      await emitTuningEvent(cx, nextWf, actor.id, 'lead', 'delivery_reviewed', `独立验收结论 (${actor.id}): ${decision}`, reviewRecord);
      await syncTuningCheckpointToTaskTx(cx, nextWf, {
        memberId: actor.id,
        branchKey: 'lead',
        stage: decision === 'accepted' ? '独立验收签收结项 · lead' : '独立验收退回整改 · lead',
        kind: decision === 'accepted' ? 'final' : 'progress',
        reportedState: decision === 'accepted' ? 'completed' : 'working',
        summary: `### ${decision === 'accepted' ? '✅ 独立验收已签收结项' : '🔁 独立验收退回继续整改'}\n\n- **审核人**：@${actor.id}\n- **审核结论**：${decision}\n- **审核意见**：${reviewRecord.note || '无额外备注'}`,
        decisions: [`独立验收结论：${decision}`],
        source: actor.source === 'web' ? 'web' : 'mcp',
      });
      return { workflow: nextWf, review: reviewRecord };
    }

    if (action === 'guardrail_ack') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      // F12: Require an active pending guardrail review AND forbid reviving cancelled/completed branches!
      ensure(!['cancelled', 'completed'].includes(b.status), 'INVALID_STATE', `分支 ${b.branch_key} 已处于终态 (${b.status})，不可通过守护复核恢复，请使用显式重开流程`, 409);
      ensure(
        b.guardrail_review_pending === true || b.status === 'paused_guardrail',
        'NO_PENDING_GUARDRAIL_REVIEW',
        `分支 ${b.branch_key} 当前没有待处理的 Token 守护复核事项`,
        409,
      );
      const decision = z.enum(['continue', 'pause']).parse(rawInput.decision || 'continue');
      if (decision === 'continue') {
        assertWorkflowExecutable(workflow, null, '恢复探索');
        await assertBranchNotQuarantined(cx, workflowId, b, '恢复探索');
        await assertBranchNotStopping(cx, workflowId, b, '恢复探索');
      }
      const note = String(rawInput.note || (decision === 'continue' ? '主控复核允许继续探索，重置无进展计数' : '主控复核决定暂停该分支')).slice(0, 400);
      const nextStatus = decision === 'continue' ? 'idle' : 'paused';
      if (decision === 'pause') await supersedeExecutionDispatches(cx, workflowId, b.branch_key);
      const baseNextRt = decision === 'pause'
        ? { ...(b.runtime_context_json || {}), pause_origin: 'manual_branch' }
        : (() => { const r = { ...(b.runtime_context_json || {}) }; delete r.pause_origin; return r; })();
      const nextRt = withFreshSummaryMeta(baseNextRt, { text: note, source: 'control:guardrail_ack', workflow, branch: b });
      const b2 = await one(
        `UPDATE tuning_branches SET status=$2, no_progress_rounds=0, guardrail_review_pending=false, epoch=epoch+1, runtime_context_json=$4, last_summary=$3, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [b.id, nextStatus, note, JSON.stringify(nextRt)],
        cx,
      );
      const gState = await refreshGuardrailTotals(cx, workflowId);
      await enqueueDispatch(cx, workflow, workflow.task_number, b2, decision === 'continue' ? 'resume_branch' : 'pause_branch', { note });
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'guardrail_acked', `Token 守护复核 (${b2.branch_key}): ${decision === 'continue' ? '继续执行' : '暂停探索'}`, { note, guardrail_state: gState });
      return { workflow, branch: b2, guardrail_state: gState };
    }

    if (action === 'ask_branch') {
      const fromBranch = String(rawInput.from_branch || '');
      const rawTo = String(rawInput.to_branch || '').trim();
      let toBranch = ['human', 'owner', 'user'].includes(rawTo.toLowerCase()) ? 'human' : rawTo;
      const isHumanTarget = toBranch === 'human';
      const question = String(rawInput.question || '').trim();
      const rawKind = String(rawInput.kind || '');
      const askKind = ['question', 'resource_fetch', 'network_blocked', 'conflict_arbitration', 'escalation', 'auto_stall_escalation', 'session_input_required'].includes(rawKind)
        ? rawKind
        : (isHumanTarget ? 'escalation' : 'question');
      const effectiveKind = isHumanTarget && askKind === 'question' ? 'escalation' : askKind;
      const rawCategory = String(rawInput.escalation_category || '').trim();
      const escalationCategory = ['engineering_blocker', 'business_decision', 'permission_required', 'resource_unavailable'].includes(rawCategory)
        ? rawCategory
        : '';
      const resourceHint = String(rawInput.resource_hint || '').trim().slice(0, 400);
      const rawAttemptedFixes = Array.isArray(rawInput.attempted_fixes)
        ? rawInput.attempted_fixes.map(x => String(x || '').trim().slice(0, 400)).filter(Boolean).slice(0, 8)
        : [];
      ensure(question.length >= 2, 'QUESTION_REQUIRED', '请输入跨分支协作问题或需人工确认的阻塞说明', 400);
      const fromRow = await getBranch(fromBranch);
      let toRow = null;
      let reroutedFromTarget = null;
      let validatedAttemptedFixes = rawAttemptedFixes;
      if (isHumanTarget) {
        ensure(
          fromRow.role === 'master' || fromBranch === 'lead',
          'HUMAN_ESCALATION_LEAD_ONLY',
          '子任务遇到阻塞请先调用 tuning_ask(..., to_branch="lead") 上报主控裁决，由主控穷尽自愈后再决定是否向人工 (to_branch="human") 升级确认',
          400,
        );
        // AR06 & AR10: Enforce self-healing proof across ALL kinds targeting 'human' via MCP, EXCEPT genuine business/permission decisions!
        const isDirectDecisionCategory = escalationCategory === 'business_decision' || escalationCategory === 'permission_required';
        if (actor?.source === 'mcp' && effectiveKind !== 'auto_stall_escalation' && effectiveKind !== 'session_input_required' && !isDirectDecisionCategory) {
          validatedAttemptedFixes = validateEngineeringSelfHealingAttempts(rawAttemptedFixes);
          ensure(
            validatedAttemptedFixes.length >= 2,
            'SELF_HEALING_REQUIRED',
            '禁止试一两次不行、提交重复文字（如连续写“查看日志”）或空泛未来计划（如“稍后处理/等待别人”）、或换 kind 标签绕过自愈闸门！工程/环境/容器/依赖/代码故障必须先由主控与子任务自主排障修复，并在 attempted_fixes 中提供至少 2 项不重复且含具体动作与原始报错/验证结果的不同修复方案；如确属需负责人拍板的业务口径二选一或外部账号授权，请显式设置 escalation_category="business_decision" 或 "permission_required"。',
            400,
          );
        }
      } else {
        toRow = await getBranch(toBranch);
        // AR05: NEVER enqueue a wakeup to an unexecutable (paused/cancelled/completed/quarantined/queued/unready) target!
        const isTargetExecutable = (row) => Boolean(
          row
          && !['paused', 'paused_guardrail', 'cancelled', 'completed', 'quarantined', 'queued'].includes(row.status)
          && !(row.track === 'track_formal' && !row.design_ready)
          && row.runtime_context_json?.never_started !== true,
        );
        if (!isTargetExecutable(toRow)) {
          const leadFallback = (toBranch !== 'lead' && fromBranch !== 'lead')
            ? await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key='lead'`, [workflowId], cx)
            : null;
          if (leadFallback && isTargetExecutable(leadFallback)) {
            reroutedFromTarget = toBranch;
            toBranch = 'lead';
            toRow = leadFallback;
          } else {
            ensure(
              false,
              'TARGET_BRANCH_INACTIVE',
              `目标分支「${toBranch}」当前状态为 ${toRow.status}${toRow.track === 'track_formal' && !toRow.design_ready ? '（尚未通过 DESIGN_READY 准入）' : ''}，无法接收或执行唤醒；请改向活跃主控 lead 提问或先激活目标分支。`,
              409,
              { target_branch: toBranch, target_status: toRow.status },
            );
          }
        }
      }
      assertWorkflowExecutable(workflow, fromRow, isHumanTarget ? '升级请求人工确认' : '发起跨分支提问');
      await assertBranchNotQuarantined(cx, workflowId, fromRow, isHumanTarget ? '升级请求人工确认' : '发起跨分支提问');
      await assertBranchNotStopping(cx, workflowId, fromRow, isHumanTarget ? '升级请求人工确认' : '发起跨分支提问');
      if (!isHumanTarget) {
        const openEdges = await many(`SELECT from_branch, to_branch FROM tuning_waits WHERE workflow_id=$1 AND status='open'`, [workflowId], cx);
        // Fix #6 from v0.4.2: FULL DFS cycle detection (catches 2-node and 3+ node cycles!)
        const cycle = detectWaitCycle(openEdges, fromBranch, toBranch);
        ensure(!cycle, 'WAIT_CYCLE_DETECTED', `检测到跨分支等待环路 (${cycle?.join(' -> ')})，已拦截以防死锁`, 409, { cycle });
      }
      const waitMeta = {
        ...(resourceHint ? { resource_hint: resourceHint } : {}),
        ...(validatedAttemptedFixes.length ? { attempted_fixes: validatedAttemptedFixes } : {}),
        ...(escalationCategory ? { escalation_category: escalationCategory } : {}),
        ...(reroutedFromTarget ? { original_target_branch: reroutedFromTarget, rerouted_reason: 'target_branch_inactive' } : {}),
        ...(isHumanTarget ? { escalation_target: 'human', owner_member_id: workflow.created_by } : {}),
      };
      const wait = await one(
        `INSERT INTO tuning_waits(workflow_id, from_branch, to_branch, kind, metadata_json, question, created_by)
         VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [workflowId, fromBranch, toBranch, effectiveKind, JSON.stringify(waitMeta), question, actor.id],
        cx,
      );
      const kindLabels = {
        question: '跨分支提问',
        resource_fetch: '容器受限·请求代取资源',
        network_blocked: '网络受阻求助',
        conflict_arbitration: '冲突仲裁求助',
        escalation: '硬阻塞·升级人工确认',
        auto_stall_escalation: '防空转自动熔断·待人工确认',
      };
      const kindLabel = kindLabels[effectiveKind] || '跨分支提问';
      const askSummary = isHumanTarget
        ? `[${kindLabel}] 等待负责人 (@${workflow.created_by}) 确认: ${question.slice(0, 100)}`
        : `[${kindLabel}] 等待 ${toBranch} 回复: ${question.slice(0, 80)}`;
      const askRt = withFreshSummaryMeta(fromRow.runtime_context_json, {
        text: askSummary,
        source: isHumanTarget ? 'control:escalate_human' : 'control:ask_branch',
        workflow,
        branch: fromRow,
        id: `ask_${wait.id}`,
      });
      await cx.query(
        `UPDATE tuning_branches SET status='waiting_answer', last_summary=$2, runtime_context_json=$3, updated_at=now() WHERE id=$1`,
        [fromRow.id, askSummary, JSON.stringify(askRt)],
      );
      if (isHumanTarget) {
        await notify(cx, workflow.task_id, workflow.created_by, 'tuning_human_escalation', `tuning:hum_esc:${wait.id}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          wait_id: wait.id,
          from_branch: fromBranch,
          kind: effectiveKind,
          summary: question.slice(0, 220),
          message: question.slice(0, 260),
          url: `/tuning/${workflowId}?tab=waits`,
        });
        await emitTuningEvent(cx, workflow, actor.id, fromBranch, 'branch_human_escalation', `${fromBranch} 已暂停推进并升级请求人工确认 (${kindLabel})`, {
          wait_id: wait.id,
          kind: effectiveKind,
          resource_hint: resourceHint,
          to_branch: 'human',
          owner_member_id: workflow.created_by,
          question,
        });
      } else {
        const wakeupPrompt = [
          `[AM·TASK-${workflow.task_number} · A2A ${kindLabel} (wait_id="${wait.id}")]`,
          `来自子任务：${fromBranch}（${fromRow.title}${fromRow.assignee_member_id ? ` · @${fromRow.assignee_member_id}` : ''}）`,
          ...(resourceHint ? [`涉及资源/仓库/路径提示：${resourceHint}`] : []),
          `求助/问题正文：\n${question}`,
          effectiveKind === 'resource_fetch' || effectiveKind === 'network_blocked'
            ? `请优先帮该子任务代取所需私有仓库文件/镜像信息/资料（或通过 AgentMesh 文档/产物上传共享），然后立即调用 MCP \`tuning_answer(workflow_id="${workflowId}", wait_id="${wait.id}", answer="<代取内容或结论>", artifact_refs=[...])\` 唤醒「${fromBranch}」继续推进！（注意：主控只做代取中转，不要顺手抢占该子任务的实机实验/改码活。）`
            : `请立即评估并调用 MCP \`tuning_answer(workflow_id="${workflowId}", wait_id="${wait.id}", answer="<明确答复或裁决>")\` 解除「${fromBranch}」的等待状态。`,
        ].join('\n');
        await enqueueDispatch(cx, workflow, workflow.task_number, toRow, 'wakeup_branch', {
          wait_id: wait.id,
          kind: effectiveKind,
          resource_hint: resourceHint,
          from_branch: fromBranch,
          question,
          prompt: wakeupPrompt,
          dsh_prompt: wakeupPrompt,
          steer_now: effectiveKind !== 'question',
          dedupe_suffix: wait.id,
        });
        await emitTuningEvent(cx, workflow, actor.id, fromBranch, 'branch_question', `${fromBranch} 向 ${toBranch} 发起${kindLabel}`, { wait_id: wait.id, kind: effectiveKind, resource_hint: resourceHint, to_branch: toBranch, question });
      }
      return { workflow, wait };
    }

    if (action === 'answer_branch') {
      const waitId = z.uuid().parse(rawInput.wait_id);
      const answer = String(rawInput.answer || '').trim();
      const artifactRefs = Array.isArray(rawInput.artifact_refs)
        ? rawInput.artifact_refs.map(x => String(x || '').trim()).filter(Boolean).slice(0, 10)
        : [];
      ensure(answer.length >= 2, 'ANSWER_REQUIRED', '请输入具体的实质性回复内容（至少 2 个字符）', 400);
      const wait = await one(`SELECT * FROM tuning_waits WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [waitId, workflowId], cx);
      ensure(wait && wait.status === 'open', 'NOT_FOUND', '未找到待回复的跨分支提问', 404);
      const isHumanWait = wait.to_branch === 'human';
      // AR06: Human-targeted waits MUST be answered by a real authenticated Web user — NEVER by an automated MCP agent impersonating the owner!
      if (isHumanWait) {
        ensure(
          actor?.source === 'web',
          'HUMAN_WEB_CONFIRMATION_REQUIRED',
          '该事项已升级等待人类负责人在工作台 Web 端亲自确认裁决，禁止任何智能体通过 MCP 身份代答人工问题或清零熔断（如需补充建议请调用 tuning_report_milestone 留档）。',
          403,
        );
      }
      const mergedMeta = {
        ...(wait.metadata_json && typeof wait.metadata_json === 'object' ? wait.metadata_json : {}),
        ...(artifactRefs.length ? { artifact_refs: artifactRefs } : {}),
      };
      const updatedWait = await one(
        `UPDATE tuning_waits SET answer=$2, metadata_json=$4, status='answered', answered_by=$3, answered_at=now() WHERE id=$1 RETURNING *`,
        [waitId, answer, actor.id, JSON.stringify(mergedMeta)],
        cx,
      );
      if (isHumanWait) {
        await cx.query(
          `UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE dedupe IN ($1, $2)`,
          [`tuning:hum_esc:${waitId}`, `tuning:stall_esc:${waitId}`],
        );
      }
      const fromRow = await getBranch(wait.from_branch);
      const remainingOpen = Number((await one(
        `SELECT count(*)::int AS cnt FROM tuning_waits WHERE workflow_id=$1 AND from_branch=$2 AND status='open'`,
        [workflowId, wait.from_branch],
        cx,
      ))?.cnt || 0);
      const qLeases = await getQuarantinedLeases(cx, workflowId, fromRow.branch_key);
      const canWakeup = remainingOpen === 0
        && workflow.status === 'running'
        && fromRow.status === 'waiting_answer'
        && qLeases.length === 0;
      const responderLabel = isHumanWait ? `人工负责人 (@${actor.id})` : wait.to_branch;
      const nextSummary = canWakeup
        ? `已收齐全部答复（最新来自 ${responderLabel}）并解除等待: ${answer.slice(0, 100)}`
        : remainingOpen > 0
          ? `已收到 ${responderLabel} 回复，仍有 ${remainingOpen} 个待回复问题未结清，继续等待`
          : `已记录 ${responderLabel} 答复（当前工作流/分支处于 ${workflow.status === 'paused' ? '全局暂停' : fromRow.status}，未自动唤醒）`;
      const ansRtBase = { ...(fromRow.runtime_context_json || {}) };
      if (fromRow.role === 'master' || fromRow.branch_key === 'lead' || isHumanWait) {
        ansRtBase.consecutive_no_progress_pulses = 0;
        delete ansRtBase.auto_escalated_at;
        delete ansRtBase.auto_escalated_wait_id;
      }
      const deferredCloseout = canWakeup ? ansRtBase.pending_closeout_dispatch : null;
      if (canWakeup && ansRtBase.pending_closeout_dispatch) {
        delete ansRtBase.pending_closeout_dispatch;
      }
      const deferredStillValid = Boolean(
        deferredCloseout
        && Number(deferredCloseout.objective_version) === Number(workflow.objective_version)
        && (!deferredCloseout.candidate_experiment_id
          || String(workflow.current_best_json?.experiment_id || '') === String(deferredCloseout.candidate_experiment_id)),
      );
      const deferredCanAutoExec = deferredStillValid && String(fromRow.harness || 'dsh').toLowerCase() === 'dsh';
      const effectiveNextStatus = canWakeup
        ? (deferredCanAutoExec ? 'running' : 'idle')
        : fromRow.status;
      const ansRt = withFreshSummaryMeta(ansRtBase, {
        text: deferredStillValid ? `${nextSummary}；已触发队列中等待的交付收尾派发` : nextSummary,
        source: 'control:answer_branch',
        workflow,
        branch: fromRow,
        id: `ans_${waitId}`,
      });
      const woke = await one(
        `UPDATE tuning_branches SET status=$3, last_summary=$2, runtime_context_json=$4, updated_at=now() WHERE id=$1 RETURNING *`,
        [fromRow.id, ansRt.summary_meta.text, effectiveNextStatus, JSON.stringify(ansRt)],
        cx,
      );
      if (canWakeup) {
        const answerWakePrompt = isHumanWait
          ? [
              `[AM·TASK-${workflow.task_number} · 负责人 (@${actor.id}) 人工确认回复与唤醒 (wait_id="${waitId}")]`,
              `此前升级/熔断的阻塞说明：${String(wait.question || '').slice(0, 320)}`,
              `负责人最新裁决与指示：\n${answer}`,
              ...(artifactRefs.length ? [`关联共享产物/文件引用：${artifactRefs.join(' ; ')}`] : []),
              `防空转熔断计数器已清零。请主控立即依据负责人指示采取明确动作（调用 \`tuning_dispatch_branch\` 下发可执行指令给对应子任务，或按指示推进收尾/调整策略），严禁未落动作就再次静默回 idle！`,
            ].join('\n')
          : [
              `[AM·TASK-${workflow.task_number} · 来自 ${wait.to_branch} 的 A2A 回复与唤醒 (wait_id="${waitId}")]`,
              `你之前的求助/提问：${String(wait.question || '').slice(0, 300)}`,
              `对方回复与代取结果：\n${answer}`,
              ...(artifactRefs.length ? [`关联共享产物/文件引用：${artifactRefs.join(' ; ')}`] : []),
              `请立即基于以上答复继续推进你的子任务（workflow_id="${workflowId}", branch_key="${woke.branch_key}"），阶段完成后务必调用 \`tuning_report_milestone\` 回报主控。`,
            ].join('\n');
        await enqueueDispatch(cx, workflow, workflow.task_number, woke, 'wakeup_branch', {
          wait_id: waitId,
          answer,
          artifact_refs: artifactRefs,
          prompt: answerWakePrompt,
          dsh_prompt: answerWakePrompt,
          dedupe_suffix: 'ans-' + waitId,
        });
        if (deferredStillValid) {
          await enqueueDispatch(cx, workflow, workflow.task_number, woke, 'dsh_turn', {
            dsh_prompt: deferredCloseout.prompt,
            prompt: deferredCloseout.prompt,
            run_label: deferredCloseout.run_label || `交付收尾 · v${workflow.objective_version}`,
            objective_version: workflow.objective_version,
            candidate_experiment_id: deferredCloseout.candidate_experiment_id || null,
            closeout_attempt: Number(deferredCloseout.attempt || 1),
            closeout_mode: true,
            dispatch_capability: deferredCanAutoExec ? 'auto_execute_dsh' : 'bind_only_manual_start',
            dedupe_suffix: `${deferredCloseout.dedupe_suffix || `co-v${workflow.objective_version}`}-w${waitId.slice(0, 8)}`,
          });
        }
      }
      await emitTuningEvent(cx, workflow, actor.id, isHumanWait ? 'human' : wait.to_branch, 'branch_answered',
        canWakeup
          ? `${responderLabel} 回复并唤醒 ${wait.from_branch}`
          : `${responderLabel} 已记录对 ${wait.from_branch} 的答复（剩余未决依赖 ${remainingOpen} 条，${workflow.status === 'paused' ? '工作流暂停未唤醒' : '保持原态'}）`,
        { wait_id: waitId, answer, artifact_refs: artifactRefs, remaining_open_waits: remainingOpen, woken_up: canWakeup, human_escalation: isHumanWait });
      return { workflow, wait: updatedWait, branch: woke, remaining_open_waits: remainingOpen, woken_up: canWakeup };
    }

    if (action === 'dispatch_dsh') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      assertWorkflowExecutable(workflow, b, '下发推理指令');
      await assertBranchNotQuarantined(cx, workflowId, b, '下发推理指令');
      await assertBranchNotStopping(cx, workflowId, b, '下发推理指令');
      // H03: Lock dispatch_dsh to operator's observed objective_version AND branch epoch (400 if omitted, 409 if stale)!
      ensure(
        rawInput.expected_objective_version != null,
        'EXPECTED_VERSION_REQUIRED',
        '下发推理指令必须携带当前目标版本号 expected_objective_version，以防旧目标草稿在改标后被当作新目标指令执行',
        400,
      );
      ensure(
        rawInput.expected_branch_epoch != null,
        'EXPECTED_EPOCH_REQUIRED',
        '下发推理指令必须携带分支当前代次 expected_branch_epoch，以防暂停或切流前的旧指令晚到执行',
        400,
      );
      ensure(
        Number(rawInput.expected_objective_version) === Number(workflow.objective_version),
        'OBJECTIVE_VERSION_CONFLICT',
        `目标已变更为 v${workflow.objective_version}（当前指令草稿基于旧目标 v${rawInput.expected_objective_version}），已拦截执行；请核对新目标后再发送`,
        409,
        { current_version: workflow.objective_version, current_objective: workflow.objective_json },
      );
      ensure(
        Number(rawInput.expected_branch_epoch) === Number(b.epoch),
        'BRANCH_EPOCH_CONFLICT',
        `分支 ${b.branch_key} 代次已变更为 epoch ${b.epoch}（当前草稿基于 epoch ${rawInput.expected_branch_epoch}），已拦截晚到指令；请刷新后再发送`,
        409,
        { current_epoch: b.epoch },
      );
      const dshPrompt = String(rawInput.prompt || '').trim();
      ensure(dshPrompt.length >= 1, 'PROMPT_REQUIRED', '请提供推理/分析指令', 400);
      // AR03: Prevent mechanical identical-prompt dispatch repetition when branch already has >= 2 consecutive no-progress rounds without new evidence!
      const promptHash = createHash('sha256').update(dshPrompt.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
      const prevPromptHash = String(b.runtime_context_json?.last_dispatched_prompt_hash || '');
      const prevPromptRepeatCnt = Number(b.runtime_context_json?.same_prompt_repeat_count || 0);
      if (
        actor?.source === 'mcp'
        && b.role !== 'master'
        && Number(b.no_progress_rounds || 0) >= 2
        && prevPromptHash
        && prevPromptHash === promptHash
      ) {
        ensure(
          false,
          'DUPLICATE_HYPOTHESIS_DISPATCH',
          `分支 ${b.branch_key} 已连续 ${b.no_progress_rounds} 轮无进展且本条派发指令与上一轮完全重复；请说明本轮要区分的新假设/新变量、改动代码或配置后再派发（改动后的复验或换新指令可正常下发）。`,
          409,
          { branch_key: b.branch_key, no_progress_rounds: b.no_progress_rounds },
        );
      }
      let activeBranchGrant = null;
      if (b.codexweb_grant_id) {
        activeBranchGrant = await one(
          `SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`,
          [b.codexweb_grant_id],
          cx,
        );
        ensure(activeBranchGrant, 'CODEXWEB_GRANT_REVOKED', `分支 ${b.branch_key} 的同事 CodexWeb 授权已撤销，无法继续派发指令`, 403);
      }
      const runLabel = String(rawInput.run_label || `主控派活 · ${(b.harness || 'dsh').toUpperCase()}`).slice(0, 140);
      const nextDispRt = {
        ...(b.runtime_context_json || {}),
        last_dispatched_prompt_hash: promptHash,
        same_prompt_repeat_count: prevPromptHash === promptHash ? (prevPromptRepeatCnt + 1) : 1,
      };
      const bRunning = await one(
        `UPDATE tuning_branches SET status='running', runtime_context_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [b.id, JSON.stringify(nextDispRt)],
        cx,
      );
      const dispatch = await enqueueDispatch(cx, workflow, workflow.task_number, bRunning, 'dsh_turn', {
        dsh_prompt: dshPrompt,
        prompt: dshPrompt,
        run_label: runLabel,
        delegated_a2a: Boolean(activeBranchGrant),
        ...(rawInput.steer_now === true ? { steer_now: true } : {}),
        ...(rawInput.silence_pulse_stage != null ? { silence_pulse_stage: Number(rawInput.silence_pulse_stage) } : {}),
        dedupe_suffix: 'dsh-' + randomUUID().slice(0, 8),
      });
      await emitTuningEvent(cx, workflow, actor.id, b.branch_key, 'dsh_dispatched',
        activeBranchGrant
          ? `向同事 @${activeBranchGrant.grantor_member_id} 授权的分支 ${b.branch_key} (${activeBranchGrant.agent_name} · ${(b.harness || 'dsh').toUpperCase()}) 下发 A2A 指令`
          : `向分支 ${b.branch_key} (${(b.harness || 'dsh').toUpperCase()}) 派发执行任务`,
        {
          dispatch_id: dispatch.id,
          run_label: runLabel,
          grant_id: activeBranchGrant?.id || null,
        });
      return {
        workflow,
        branch: bRunning,
        dispatch,
        ...(activeBranchGrant ? { __postA2APush: { grant: activeBranchGrant, dispatch } } : {}),
      };
    }

    if (action === 'release_branch_leases') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已验收结项，不可重复操作放卡', 409);
      const b = await getBranch(String(rawInput.branch_key || ''));
      await assertBranchNotQuarantined(cx, workflowId, b, '主动放卡');
      const ejState = inspectExternalJobState(b);
      const stoppingOwn = await many(`SELECT id FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state='stopping'`, [workflowId, b.branch_key], cx);
      // L05: Commit quarantine state BEFORE returning 409 so re-reads immediately see quarantined leases & reconcile entry!
      if (ejState.stale) {
        return persistStaleJobQuarantineTx(cx, workflow, actor, b, ejState, '主动放卡');
      }
      ensure(
        !ejState.active && stoppingOwn.length === 0 && b.runtime_context_json?.stop_pending !== true,
        ejState.active ? 'EXTERNAL_JOB_ACTIVE' : 'STOP_CONFIRMATION_PENDING',
        ejState.active
          ? `分支 ${b.branch_key} 尚有运行中的外部实验作业 ${ejState.job_id}，禁止在未确认作业退出前放卡`
          : `分支 ${b.branch_key} 尚有 ${stoppingOwn.length} 张停止确认中卡位，请等待停机回执确认后释放`,
        409,
      );
      const reason = String(rawInput.reason || '阶段完成，主动释放卡位供其他分支/用户复用').slice(0, 400);
      const released = await releaseBranchLeases(cx, workflowId, b.branch_key, { includeQuarantined: false });
      if (released.length) {
        await appendResourceHistory(cx, workflowId, {
          action: 'release',
          branch_key: b.branch_key,
          server: released[0].server_id,
          dies: released.map(l => l.die_id),
          note: reason,
        });
      }
      const relSummary = `${b.last_summary} | 已释放 ${released.length} 卡: ${reason}`;
      const relRt = withFreshSummaryMeta(b.runtime_context_json, { text: relSummary, source: 'control:release_branch_leases', workflow, branch: b });
      const b2 = await one(
        `UPDATE tuning_branches SET current_resource_node=NULL, last_summary=$2, runtime_context_json=$3, updated_at=now() WHERE id=$1 RETURNING *`,
        [b.id, relSummary, JSON.stringify(relRt)],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, b.branch_key, 'leases_released', `分支 ${b.branch_key} 主动释放 ${released.length} 张 NPU 卡位`, { reason, released_count: released.length });
      return { workflow, branch: b2, released_leases: released };
    }

    // Dynamic shared-pool failover: atomic check BEFORE releasing old leases; enforces strict die_count >= neededCount & DESIGN_READY gate (F13)!
    if (action === 'switch_resource') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      assertWorkflowExecutable(workflow, b, '切换候选算力');
      await assertBranchNotQuarantined(cx, workflowId, b, '切换候选算力');
      // K02 & L05: NEVER swap out old dies while an active/stale external job or stopping lease is still unconfirmed on the old server!
      const ejSwitch = inspectExternalJobState(b);
      if (ejSwitch.stale) {
        return persistStaleJobQuarantineTx(cx, workflow, actor, b, ejSwitch, '切换候选算力');
      }
      await assertBranchNotStopping(cx, workflowId, b, '切换候选算力');
      ensure(
        !ejSwitch.active,
        'EXTERNAL_JOB_ACTIVE',
        `原节点尚有运行中的外部实验作业 ${ejSwitch.job_id} 未确认退出，禁止直接换机释放原卡；请先暂停并确认作业停止后再切机`,
        409,
      );
      // F13: Queued / Track-Formal branches without DESIGN_READY MUST NOT allocate active NPU leases!
      if (b.status === 'queued' || (b.track === 'track_formal' && !b.design_ready)) {
        ensure(
          false,
          'DESIGN_READY_REQUIRED',
          `分支 ${b.branch_key} 尚未通过 DESIGN_READY 准入门禁（当前状态 ${b.status}），禁止提前占卡；请先通过 DESIGN_READY 并恢复分支后再借用算力`,
          409,
        );
      }
      const reason = String(rawInput.reason || '原共享服务器被他人占用/抢卡，切换至候选算力池备机').slice(0, 400);
      const prevActiveLeases = await many(
        `SELECT * FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state='active' ORDER BY server_id, die_id FOR UPDATE`,
        [workflowId, b.branch_key],
        cx,
      );
      const prevServer = prevActiveLeases[0]?.server_id || b.current_resource_node || null;
      const poolInfo = await getDynamicResourcePool(cx);
      const candidates = Array.isArray(workflow.candidate_resources_json) && workflow.candidate_resources_json.length
        ? workflow.candidate_resources_json.map(c => c.node)
        : poolInfo.resources.map(r => r.node);
      const requestedServer = rawInput.target_server ? String(rawInput.target_server) : null;
      const neededCount = Math.max(1, Math.min(16, Number(rawInput.die_count || prevActiveLeases.length || (b.dies_json?.length || 1))));
      const allowDowngrade = rawInput.allow_downgrade === true;
      const searchOrder = requestedServer
        ? [requestedServer]
        : candidates.filter(n => n !== prevServer);
      let chosenServer = null;
      let chosenDies = [];
      let maxIdleFound = 0;
      let bestPartialServer = null;
      for (const srv of searchOrder) {
        const idleSlots = poolInfo.die_pool.filter(s => s.server === srv && s.state === 'idle');
        if (idleSlots.length > maxIdleFound) {
          maxIdleFound = idleSlots.length;
          bestPartialServer = srv;
        }
        if (idleSlots.length >= neededCount) {
          chosenServer = srv;
          chosenDies = idleSlots.slice(0, neededCount).map(s => ({ server: srv, die: s.die }));
          break;
        }
      }
      if (!chosenServer && allowDowngrade && bestPartialServer && maxIdleFound >= 1) {
        const idleSlots = poolInfo.die_pool.filter(s => s.server === bestPartialServer && s.state === 'idle');
        chosenServer = bestPartialServer;
        chosenDies = idleSlots.slice(0, Math.min(neededCount, idleSlots.length)).map(s => ({ server: bestPartialServer, die: s.die }));
      }
      if (!chosenServer || chosenDies.length < (allowDowngrade ? 1 : neededCount)) {
        const heldText = prevActiveLeases.length > 0
          ? `未执行切换，原 ${prevActiveLeases.length} 张卡位仍保留在 ${prevServer || '原节点'}`
          : '未执行切换';
        const availText = maxIdleFound > 0
          ? `目标候选机最多仅余 ${maxIdleFound} 张空闲卡（不足请求的 ${neededCount} 卡）`
          : '目标候选算力池当前无任何空闲卡位';
        ensure(
          false,
          'NO_FALLBACK_RESOURCE',
          `${availText}；${heldText}。如需降配请调小申请卡数，或先手动执行「暂停放卡」释放原卡位。`,
          409,
          { requested_dies: neededCount, max_available_dies: maxIdleFound, retained_dies: prevActiveLeases.length, retained_server: prevServer },
        );
      }
      // Atomic swap: only release old leases AFTER confirming sufficient target dies exist!
      const prevLeases = await many(
        `UPDATE tuning_leases SET state='preempted', updated_at=now()
         WHERE workflow_id=$1 AND branch_key=$2 AND state='active' RETURNING *`,
        [workflowId, b.branch_key],
        cx,
      );
      if (prevLeases.length) {
        await appendResourceHistory(cx, workflowId, {
          action: 'preempted_release',
          branch_key: b.branch_key,
          server: prevLeases[0].server_id,
          dies: prevLeases.map(l => l.die_id),
          note: reason,
        });
      }
      await allocateLeases(cx, workflowId, b.branch_key, chosenDies);
      await appendResourceHistory(cx, workflowId, {
        action: 'failover_borrow',
        branch_key: b.branch_key,
        from_server: prevServer,
        server: chosenServer,
        dies: chosenDies.map(d => d.die),
        note: `自动切换至候选机 ${chosenServer} (${chosenDies.length}卡)：${reason}`,
      });
      const swSummary = `已切换共享算力至 ${chosenServer} (${chosenDies.map(d => 'Die' + d.die).join(',')})：${reason}`;
      const swRt = withFreshSummaryMeta(b.runtime_context_json, { text: swSummary, source: 'control:switch_resource', workflow, branch: b });
      const b2 = await one(
        `UPDATE tuning_branches SET epoch=epoch+1, dies_json=$2, current_resource_node=$3, last_summary=$4, runtime_context_json=$5, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [b.id, JSON.stringify(chosenDies), chosenServer, swSummary, JSON.stringify(swRt)],
        cx,
      );
      await enqueueDispatch(cx, workflow, workflow.task_number, b2, 'resume_branch', { reason: `算力切换至 ${chosenServer}: ${reason}`, dedupe_suffix: 'sw-' + chosenServer });
      await emitTuningEvent(cx, workflow, actor.id, b.branch_key, 'resource_switched', `分支 ${b.branch_key} 动态切卡：${prevServer || '无'} → ${chosenServer} (${chosenDies.length}卡)`, {
        from_server: prevServer,
        to_server: chosenServer,
        dies: chosenDies,
        reason,
      });
      return { workflow, branch: b2, chosen_server: chosenServer, dies: chosenDies };
    }

    if (action === 'handoff_harness') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已独立验收结项，不可执行 Harness 切流', 409);
      const b = await getBranch(String(rawInput.branch_key || ''));
      ensure(b.status !== 'completed', 'BRANCH_TERMINAL', `分支 ${b.branch_key} 已完成结项，不可执行 Harness 切流`, 409);
      await assertBranchNotQuarantined(cx, workflowId, b, '无感切换 Harness');
      const toHarness = z.enum(['dsh', 'codex', 'agy']).parse(rawInput.to_harness);
      const fromHarness = b.harness || 'dsh';
      const harnessChanged = toHarness !== fromHarness;
      const curProvider = String(b.llm_provider || '');
      const curModel = String(b.llm_model || '');
      const curEffort = String(b.reasoning_effort || '');
      const hasExplicitModel = rawInput.llm_model !== undefined || rawInput.llm_provider !== undefined || rawInput.reasoning_effort !== undefined;
      const nextProvider = hasExplicitModel ? String(rawInput.llm_provider || '').trim().slice(0, 80) : (harnessChanged ? '' : curProvider);
      const nextModel = hasExplicitModel ? String(rawInput.llm_model || '').trim().slice(0, 120) : (harnessChanged ? '' : curModel);
      const nextEffort = hasExplicitModel ? String(rawInput.reasoning_effort || '').trim().slice(0, 40) : (harnessChanged ? '' : curEffort);
      const modelOrEffortChanged = nextProvider !== curProvider || nextModel !== curModel || nextEffort !== curEffort;
      const agHo = await resolveBranchAgentChangeTx(b, rawInput.target_agent_id);
      const agentChanged = agHo.changed;
      ensure(
        harnessChanged || modelOrEffortChanged || agentChanged,
        'SAME_HARNESS',
        `当前分支已在 ${agHo.nextEffName} · ${toHarness.toUpperCase()} 上运行且模型/思考强度未变更，无需切换`,
        400,
      );
      const reasonCodeInput = typeof rawInput.reason_code === 'string' && rawInput.reason_code.trim()
        ? rawInput.reason_code.trim()
        : (rawInput.reason ? 'manual_switch' : 'quota_exhausted');
      const customNote = String(rawInput.reason_note ?? rawInput.reason ?? '').trim();
      const policyResolved = resolveHandoffPolicy(reasonCodeInput, customNote, rawInput.context_policy || null);
      const reason = rawInput.reason && !rawInput.reason_code
        ? String(rawInput.reason).slice(0, 400)
        : policyResolved.reasonText;
      const preserveLease = rawInput.preserve_lease !== false;
      const autoResume = rawInput.auto_resume !== false;
      if (workflow.status === 'paused' && (autoResume || rawInput.reopen)) {
        assertWorkflowExecutable(workflow, null, '无感切换 Harness 并续跑');
      }
      // L01 & L04 & L05: Re-read external job & stopping leases inside FOR UPDATE tx!
      // NEVER release leases on !preserveLease while an external job is active/stale or leases are stopping; NEVER resume while stopping!
      const ejHandoff = inspectExternalJobState(b);
      if (!preserveLease && ejHandoff.stale) {
        return persistStaleJobQuarantineTx(cx, workflow, actor, b, ejHandoff, '切换 Harness 释放卡位');
      }
      if (!preserveLease) {
        await assertBranchNotStopping(cx, workflowId, b, '切换 Harness 释放卡位');
        ensure(
          !ejHandoff.active,
          'EXTERNAL_JOB_ACTIVE',
          `分支 ${b.branch_key} 尚有运行中的外部实验作业 ${ejHandoff.job_id} 未确认退出，切换 Harness 时禁止提前释放卡位；请保留当前算力租约或先确认作业退出`,
          409,
        );
      }
      if (autoResume || rawInput.reopen) {
        await assertBranchNotStopping(cx, workflowId, b, '切换 Harness 并唤醒');
      }

      // Optional runtime_context_patch (e.g. latest container / PID / artifacts)
      const mergedRtBase = {
        ...defaultRuntimeContext(workflow.task_number, b),
        ...(b.runtime_context_json || {}),
        ...(rawInput.runtime_context && typeof rawInput.runtime_context === 'object' ? rawInput.runtime_context : {}),
      };

      if (preserveLease && Array.isArray(b.dies_json) && b.dies_json.length) {
        // Refresh existing active lease TTL so the NPU slot and running remote container are NEVER killed during handoff!
        await cx.query(
          `UPDATE tuning_leases SET generation=generation+1, expires_at=now()+interval '90 minutes', updated_at=now()
           WHERE workflow_id=$1 AND branch_key=$2 AND state='active'`,
          [workflowId, b.branch_key],
        );
      } else if (!preserveLease) {
        await releaseBranchLeases(cx, workflowId, b.branch_key, { includeQuarantined: false });
      }

      const recentEvents = await many(
        `SELECT kind, title, created_at FROM tuning_events WHERE workflow_id=$1 AND (branch_key=$2 OR branch_key IS NULL) ORDER BY id DESC LIMIT 8`,
        [workflowId, b.branch_key],
        cx,
      );
      const branchForCapsule = {
        ...b,
        runtime_context_json: mergedRtBase,
        dies_json: preserveLease ? (b.dies_json || []) : [],
        current_resource_node: preserveLease ? b.current_resource_node : null,
      };
      const { capsule, runtimeContext, handoffPrompt } = buildHandoffCapsule(workflow, workflow.task_number, branchForCapsule, {
        toHarness,
        reason,
        reasonCode: policyResolved.reasonCode,
        contextPolicy: policyResolved.contextPolicy,
        targetProvider: nextProvider,
        targetModel: nextModel,
        targetEffort: nextEffort,
        preserveLease,
        recentEvents,
      });

      const historyEntry = {
        handoff_id: capsule.handoff_id,
        ts: capsule.created_at,
        actor_id: actor.id,
        from_harness: fromHarness,
        to_harness: toHarness,
        ...(agentChanged ? {
          from_agent_id: agHo.prevEffId,
          from_agent_name: agHo.prevEffName,
          to_agent_id: agHo.nextEffId,
          to_agent_name: agHo.nextEffName,
        } : {}),
        from_llm_model: curModel || null,
        to_llm_model: nextModel || null,
        to_reasoning_effort: nextEffort || null,
        from_session_id: b.session_id || null,
        from_session_url: b.session_url || null,
        from_tokens_used: Number(b.tokens_used || 0),
        reason_code: policyResolved.reasonCode,
        context_policy: policyResolved.contextPolicy,
        omitted_for_anti_contamination: policyResolved.contextPolicy === 'clean_breakthrough',
        reason,
        preserve_lease: preserveLease,
        preserved_node: branchForCapsule.current_resource_node || null,
        preserved_dies: branchForCapsule.dies_json || [],
        preserved_container: runtimeContext.container_name || null,
        checkpoint_file: runtimeContext.checkpoint_file,
        active_step: capsule.skill_step_cursor.active_step?.title || null,
        artifacts_count: (runtimeContext.intermediate_artifacts || []).length,
      };
      const nextHistory = [...(Array.isArray(b.handoff_history_json) ? b.handoff_history_json : []), historyEntry];
      const isBranchPaused = ['paused', 'paused_guardrail'].includes(b.status);
      const isBranchTerminal = ['cancelled', 'completed'].includes(b.status);
      const isFormalUnready = (b.track === 'track_formal' && !b.design_ready) || b.status === 'queued';
      if (workflow.status === 'waiting_review' && (autoResume || rawInput.reopen)) {
        ensure(false, 'WORKFLOW_WAITING_REVIEW', '工作流处于待独立审核状态，禁止通过切换 Harness 唤醒执行；请先撤回送审单或取消勾选「立即唤醒」仅迁移配置', 409);
      }
      // H06: Inspect live open cross-branch waits so handoff NEVER transiently overwrites waiting_answer -> idle (which would drop early answer wakeups!)
      const openWaitsCnt = Number((await one(
        `SELECT count(*)::int AS cnt FROM tuning_waits WHERE workflow_id=$1 AND from_branch=$2 AND status='open'`,
        [workflowId, b.branch_key],
        cx,
      ))?.cnt || 0);
      const hasOpenWaits = openWaitsCnt > 0;
      // G06 & G03: auto_resume=false ALWAYS preserves paused/paused_guardrail/terminal state; unready formal branch ALWAYS stays queued!
      const shouldStayPaused = workflow.status === 'paused'
        || workflow.status === 'waiting_review'
        || (isBranchPaused && !autoResume)
        || (isBranchTerminal && !autoResume)
        || isFormalUnready;
      const willExecuteNow = !shouldStayPaused && !hasOpenWaits && workflow.status === 'running' && autoResume && toHarness === 'dsh';
      const nextStatus = shouldStayPaused
        ? b.status
        : hasOpenWaits
          ? 'waiting_answer'
          : ['paused', 'paused_guardrail', 'queued', 'running', 'idle', 'waiting_answer'].includes(b.status) || rawInput.reopen
            ? (willExecuteNow ? 'running' : 'idle')
            : b.status;
      if (!shouldStayPaused && runtimeContext.pause_origin) {
        delete runtimeContext.pause_origin;
      }
      if (!shouldStayPaused && !isFormalUnready) {
        delete runtimeContext.never_started;
      }

      const cwOriginBase = agHo.publicOrigin || String(workflow.codexweb_origin || process.env.HUB_CODEXWEB_URL || (hasBuiltinDevCodexWeb ? 'https://172.16.111.100:18788' : '')).replace(/\/+$/, '');
      const syncSessionId = toHarness === 'agy' ? `agy_pending_${workflowId.slice(0, 8)}_${b.branch_key}` : null;
      const syncSessionUrl = toHarness === 'agy' ? `${cwOriginBase}/agy` : null;

      const policyBadge = policyResolved.contextPolicy === 'clean_breakthrough' ? '防污染轻交接' : (policyResolved.contextPolicy === 'diagnostic_cross_check' ? '独立交叉复核' : '全量断点续跑');
      const targetModelTag = nextModel ? ` [${nextModel}${nextEffort ? `/${nextEffort}` : ''}]` : (nextEffort ? ` [思考=${nextEffort}]` : '');
      const agentSwitchTag = agentChanged ? ` · 实例 ${agHo.prevEffName} → ${agHo.nextEffName}` : '';
      const hoSummary = shouldStayPaused
        ? `已将执行配置迁移 ${fromHarness.toUpperCase()} → ${toHarness.toUpperCase()}${targetModelTag}${agentSwitchTag}（${policyBadge} · 保留原「${b.status}」状态与派发禁令，待显式恢复）：${reason}`
        : hasOpenWaits
          ? `已完成无感切流 ${fromHarness.toUpperCase()} → ${toHarness.toUpperCase()}${targetModelTag}${agentSwitchTag}（${policyBadge} · 仍有 ${openWaitsCnt} 个跨分支问题待回复，保持 waiting_answer 并在收齐答复后自动唤醒）：${reason}`
          : `已完成无感切流 ${fromHarness.toUpperCase()} → ${toHarness.toUpperCase()}${targetModelTag}${agentSwitchTag}（${policyBadge} · ${preserveLease ? '保留原容器与卡位' : '已释卡'} · 断点：${capsule.skill_step_cursor.active_step?.title || '续跑'}）：${reason}`;
      const hoRt = withFreshSummaryMeta(runtimeContext, { text: hoSummary, source: 'control:handoff_harness', workflow, branch: b, id: `ho_${capsule.handoff_id}` });
      await syncWorkflowMasterAgentTx(b, agHo);
      const b2 = await one(
        `UPDATE tuning_branches
         SET harness=$2, llm_provider=$11, llm_model=$12, reasoning_effort=$13,
             target_agent_id=$14, target_agent_name=$15, target_agent_kind=$16, target_agent_owner_id=$17,
             status=$3, session_id=$9, session_url=$10,
             dies_json=$4, current_resource_node=$5,
             runtime_context_json=$6, handoff_history_json=$7,
             no_progress_rounds=0, guardrail_review_pending=false,
             epoch=epoch+1, last_summary=$8, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [
          b.id,
          toHarness,
          nextStatus,
          JSON.stringify(branchForCapsule.dies_json),
          branchForCapsule.current_resource_node,
          JSON.stringify(hoRt),
          JSON.stringify(nextHistory),
          hoSummary,
          syncSessionId,
          syncSessionUrl,
          nextProvider,
          nextModel,
          nextEffort,
          agHo.dbAgentId,
          agHo.dbAgentName,
          agHo.dbAgentKind,
          agHo.dbAgentOwnerId,
        ],
        cx,
      );

      // Supersede any queued dispatches targeting the old harness
      await cx.query(
        `UPDATE tuning_dispatches SET status='superseded', updated_at=now()
         WHERE workflow_id=$1 AND branch_key=$2 AND status='pending' AND epoch < $3`,
        [workflowId, b2.branch_key, b2.epoch],
      );

      let dispatch = null;
      if (!shouldStayPaused && workflow.status === 'running' && (nextStatus === 'running' || nextStatus === 'idle' || nextStatus === 'waiting_answer')) {
        dispatch = await enqueueDispatch(cx, workflow, workflow.task_number, b2, 'handoff_resume', {
          note: `无感切换 ${fromHarness.toUpperCase()} → ${toHarness.toUpperCase()}${agentSwitchTag}: ${reason}`,
          handoff_capsule: capsule,
          handoff_prompt: handoffPrompt,
          auto_resume: nextStatus === 'waiting_answer' ? false : autoResume,
          dedupe_suffix: 'ho-' + capsule.handoff_id.slice(0, 8),
        });
      }

      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'harness_handoff', `无感切换${agentChanged ? '实例与' : ''} Harness：${b2.branch_key} (${fromHarness.toUpperCase()} → ${toHarness.toUpperCase()}${targetModelTag}${agentSwitchTag} · ${policyBadge})`, {
        from_harness: fromHarness,
        to_harness: toHarness,
        ...(agentChanged ? { from_agent_id: agHo.prevEffId, from_agent_name: agHo.prevEffName, to_agent_id: agHo.nextEffId, to_agent_name: agHo.nextEffName } : {}),
        from_llm_model: curModel || null,
        to_llm_model: nextModel || null,
        to_reasoning_effort: nextEffort || null,
        reason_code: policyResolved.reasonCode,
        context_policy: policyResolved.contextPolicy,
        omitted_for_anti_contamination: policyResolved.contextPolicy === 'clean_breakthrough',
        reason,
        preserve_lease: preserveLease,
        checkpoint_file: runtimeContext.checkpoint_file,
        active_step: capsule.skill_step_cursor.active_step?.title || null,
        preserved_container: runtimeContext.container_name || null,
        dispatch_id: dispatch?.id || null,
      });
      const hoPost = {};
      if (agentChanged) {
        const hoSkills = Array.isArray(b2.skills_json) && b2.skills_json.length ? b2.skills_json.map(String) : [b2.skill_ref || 'agent-led-inference-tuner'];
        const hoWs = resolveAmTaskWorkspace({
          baseProjectPath: b2.project_path,
          role: b2.role,
          track: b2.track,
          skills: hoSkills,
          taskNumber: workflow.task_number,
          workflowTitle: workflow.title,
        });
        if (agHo.updatedGrant) {
          hoPost.__postSyncBootstrap = {
            kind: 'branch',
            grant: agHo.updatedGrant,
            workflow,
            branch: b2,
            projectPath: hoWs.project_path,
            taskSubdir: hoWs.task_subdir,
            requiredSkills: hoSkills,
            overwriteOutdated: true,
          };
        } else {
          hoPost.__postOwnerBootstrap = { targetAgentId: agHo.nextEffId, workflow, branches: [b2] };
        }
        if (Array.isArray(workflow.candidate_resources_json) && workflow.candidate_resources_json.length > 0) {
          hoPost.__postComputeProvisions = [{ workflowId, branchKey: b2.branch_key, force: true }];
        }
      }
      return { workflow, branch: b2, handoff_capsule: capsule, dispatch, ...hoPost };
    }

    if (action === 'update_branch_step') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      // K03: Reject late step mutations on completed workflows or terminal branches!
      ensure(
        workflow.status !== 'completed',
        'WORKFLOW_COMPLETED',
        '工作流已验收结项，迟到的步骤状态更新已被拦截；如需新一轮调优请先显式修改目标版本重开',
        409,
      );
      ensure(
        !['completed', 'cancelled'].includes(b.status),
        'BRANCH_TERMINAL',
        `分支 ${b.branch_key} 已处于终态 (${b.status})，禁止写入新的步骤执行状态`,
        409,
      );
      // K04: Reject unready / never-started / queued branches from stamping step execution!
      const isBranchUnadmitted = b.status === 'queued'
        || b.runtime_context_json?.never_started === true
        || (b.track === 'track_formal' && !b.design_ready);
      ensure(
        !isBranchUnadmitted,
        'DESIGN_READY_REQUIRED',
        `分支 ${b.branch_key} 尚未通过准入门禁或尚未显式启动（当前状态 ${b.status}），禁止登记步骤执行状态`,
        409,
      );
      const expObjVer = rawInput.expected_objective_version ?? rawInput.objective_version;
      if (expObjVer != null) {
        ensure(
          Number(expObjVer) === Number(workflow.objective_version),
          'OBJECTIVE_VERSION_CONFLICT',
          `目标已更新至 v${workflow.objective_version}（步骤回执基于旧目标 v${expObjVer}），已拦截跨版本写入`,
          409,
          { current_version: workflow.objective_version },
        );
      }
      const expBranchEpoch = rawInput.expected_branch_epoch ?? rawInput.branch_epoch;
      if (expBranchEpoch != null) {
        ensure(
          Number(expBranchEpoch) === Number(b.epoch),
          'BRANCH_EPOCH_CONFLICT',
          `分支 ${b.branch_key} 代次已变更为 epoch ${b.epoch}（步骤回执基于旧代次 epoch ${expBranchEpoch}），已拦截过期回执`,
          409,
          { current_epoch: b.epoch },
        );
      }
      if (rawInput.skill != null && String(rawInput.skill).trim()) {
        const boundSkills = Array.isArray(b.skills_json) && b.skills_json.length ? b.skills_json : [b.skill_ref];
        ensure(
          boundSkills.includes(String(rawInput.skill).trim()),
          'SKILL_MISMATCH',
          `步骤回执指定的 Skill「${rawInput.skill}」与分支绑定 Skill [${boundSkills.join(', ')}] 不一致`,
          409,
        );
      }
      const stepId = String(rawInput.step_id || rawInput.skill_node_id || '').trim();
      const nextStepStatus = z.enum(['pending', 'running', 'done', 'waiting', 'blocked', 'skipped']).parse(rawInput.status);
      const evidence = rawInput.evidence !== undefined ? String(rawInput.evidence).trim().slice(0, 320) : undefined;
      const artifactPath = rawInput.artifact_path !== undefined ? String(rawInput.artifact_path).trim().slice(0, 260) : undefined;
      const skillNodeId = rawInput.skill_node_id ? String(rawInput.skill_node_id).slice(0, 80) : undefined;
      const skillSha256 = rawInput.skill_sha256 ? String(rawInput.skill_sha256).slice(0, 80) : undefined;
      const skipReason = rawInput.skip_reason ? String(rawInput.skip_reason).slice(0, 240) : undefined;
      const reuseFromVersion = rawInput.reuse_from_version != null ? Number(rawInput.reuse_from_version) : undefined;
      const reuseJustification = rawInput.reuse_justification ? String(rawInput.reuse_justification).trim().slice(0, 240) : undefined;
      const visits = rawInput.visits != null ? Number(rawInput.visits) : undefined;
      if (nextStepStatus === 'done') {
        const curExisting = (Array.isArray(b.step_flow_json) ? b.step_flow_json : []).find(
          s => s.id === stepId || (skillNodeId && s.skill_node_id === skillNodeId),
        );
        // L06: Require admitted, current-version evidence provenance — NEVER accept pre-start draft evidence laundered via running!
        const hasCurrentVerProof = Boolean(
          curExisting
          && Number(curExisting.evidence_objective_version ?? curExisting.objective_version) === Number(workflow.objective_version)
          && curExisting.branch_admitted !== false
          && curExisting.evidence_admitted === true
          && (String(curExisting.evidence || '').trim() || String(curExisting.artifact_path || '').trim()),
        );
        const hasIncomingProof = Boolean(evidence || artifactPath || (reuseFromVersion != null && (reuseJustification || '').length >= 6));
        ensure(
          hasIncomingProof || hasCurrentVerProof,
          'EVIDENCE_REQUIRED',
          `将步骤「${stepId}」标记为目标 v${workflow.objective_version} 已完成时必须提供当期有效实测证据或产物路径（或显式填写复用说明 reuse_justification ≥ 6 字符），禁止复用排队草稿或旧目标证据`,
          400,
        );
      }
      const nextSteps = advanceStepFlow(b.step_flow_json, b, {
        stepId,
        status: nextStepStatus,
        evidence,
        artifactPath,
        objectiveVersion: workflow.objective_version,
        skillNodeId,
        skillSha256,
        source: String(rawInput.source || 'control:update_branch_step').slice(0, 80),
        visits: Number.isSafeInteger(visits) ? visits : undefined,
        skipReason,
        reuseFromVersion,
        reuseJustification,
      });
      const b2 = await one(
        `UPDATE tuning_branches SET step_flow_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [b.id, JSON.stringify(nextSteps)],
        cx,
      );
      const changed = nextSteps.find(s => s.id === stepId || (skillNodeId && s.skill_node_id === skillNodeId));
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'step_updated', `步骤状态更新 (${b2.branch_key}): ${changed?.title || stepId} → ${nextStepStatus}`, {
        step_id: stepId,
        skill_node_id: skillNodeId || null,
        status: nextStepStatus,
        objective_version: workflow.objective_version,
        branch_epoch: b.epoch,
        evidence: evidence || '',
        artifact_path: artifactPath || '',
      });
      return { workflow, branch: b2 };
    }

    // J06 & K02 & K03 & K06: Explicit external measurement/benchmark job lifecycle reporting (with identity, TTL, stop-confirmation & terminal guards!)
    if (action === 'report_external_job') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      const ejInput = z.object({
        job_id: z.string().trim().min(1).max(120),
        status: z.enum(['queued', 'started', 'heartbeat', 'running', 'exited', 'completed', 'verified', 'failed', 'stopped', 'cancelled', 'stale']),
        step_id: z.string().trim().max(80).optional(),
        command: z.string().trim().max(320).optional(),
        pid: z.number().int().positive().nullable().optional(),
        exit_code: z.number().int().nullable().optional(),
        evidence_ref: z.string().trim().max(320).optional(),
        summary: z.string().trim().max(600).optional(),
        phase: z.string().trim().max(160).optional(),
        heartbeat_ttl_sec: z.number().int().min(5).max(86400).optional(),
        stop_unverified: z.boolean().optional(),
        expected_objective_version: z.number().int().positive().optional(),
        expected_branch_epoch: z.number().int().positive().optional(),
      }).parse(rawInput);
      const existingStopWait = b.runtime_context_json?.stop_wait || null;
      const prevEjCheck = b.runtime_context_json?.external_job || {};
      const isIncomingTerminal = TERMINAL_JOB_STATUSES.has(ejInput.status);
      const isMatchingStopConfirm = Boolean(
        isIncomingTerminal
        && (
          (existingStopWait?.job_id && existingStopWait.job_id === ejInput.job_id)
          || (prevEjCheck.job_id === ejInput.job_id && ACTIVE_JOB_STATUSES.has(prevEjCheck.status))
        ),
      );
      // K03: Reject non-stop external job updates on completed workflows or terminal branches!
      if (!isMatchingStopConfirm) {
        ensure(
          workflow.status !== 'completed',
          'WORKFLOW_COMPLETED',
          '工作流已验收结项，迟到的外部实验作业上报已被拦截，不可改写已结项步骤或激活态',
          409,
        );
        ensure(
          !['completed', 'cancelled'].includes(b.status),
          'BRANCH_TERMINAL',
          `分支 ${b.branch_key} 已处于终态 (${b.status})，拒绝新的外部实验作业状态写入`,
          409,
        );
        if (ACTIVE_JOB_STATUSES.has(ejInput.status) || ejInput.status === 'queued') {
          ensure(
            workflow.status !== 'waiting_review',
            'WORKFLOW_WAITING_REVIEW',
            '工作流当前处于待独立审核状态，禁止登记新的活跃外部实验作业',
            409,
          );
          const isUnadmitted = b.status === 'queued'
            || b.runtime_context_json?.never_started === true
            || (b.track === 'track_formal' && !b.design_ready);
          ensure(
            !isUnadmitted,
            'DESIGN_READY_REQUIRED',
            `分支 ${b.branch_key} 尚未通过准入门禁或尚未启动，禁止登记活跃外部实验作业`,
            409,
          );
        }
      }
      if (ejInput.expected_objective_version != null) {
        ensure(
          Number(ejInput.expected_objective_version) === Number(workflow.objective_version),
          'OBJECTIVE_VERSION_CONFLICT',
          `目标已变更为 v${workflow.objective_version}（外部作业基于 v${ejInput.expected_objective_version}）`,
          409,
        );
      }
      if (ejInput.expected_branch_epoch != null) {
        const allowPriorStopEpoch = isMatchingStopConfirm && Number(ejInput.expected_branch_epoch) === Number(prevEjCheck.branch_epoch);
        ensure(
          Number(ejInput.expected_branch_epoch) === Number(b.epoch) || allowPriorStopEpoch,
          'BRANCH_EPOCH_CONFLICT',
          `分支 ${b.branch_key} 代次已变更为 epoch ${b.epoch}（外部作业基于 epoch ${ejInput.expected_branch_epoch}）`,
          409,
        );
      }
      // L05: Do not allow queuing/starting a fresh job over a lost-contact (stale) external job without reconciling!
      const prevEjLiveState = inspectExternalJobState(b);
      if (!isMatchingStopConfirm && prevEjLiveState.stale && prevEjLiveState.job_id !== ejInput.job_id && ['queued', 'started', 'running'].includes(ejInput.status)) {
        return persistStaleJobQuarantineTx(cx, workflow, actor, b, prevEjLiveState, '登记新外部作业');
      }
      const nowIso = new Date().toISOString();
      const prevEj = (b.runtime_context_json?.external_job && typeof b.runtime_context_json.external_job === 'object')
        ? b.runtime_context_json.external_job
        : {};
      const terminalJobStatuses = ['exited', 'completed', 'verified', 'failed', 'stopped', 'cancelled'];
      const activeJobStatuses = ['started', 'heartbeat', 'running', 'stopping'];
      const sameJob = Boolean(prevEj.job_id && prevEj.job_id === ejInput.job_id);
      const prevRetired = Array.isArray(prevEj.retired_job_ids) ? prevEj.retired_job_ids : [];
      const prevIsTerminal = terminalJobStatuses.includes(prevEj.status);
      const prevIsActive = activeJobStatuses.includes(prevEj.status);
      // K06: Retired/superseded job or foreign heartbeat MUST NEVER overwrite the current job!
      const isRetiredIncoming = !sameJob && prevRetired.includes(ejInput.job_id);
      const isForeignHeartbeat = !sameJob && Boolean(prevEj.job_id) && ['heartbeat', 'running'].includes(ejInput.status);
      const isRevivingTerminalSameJob = sameJob && prevIsTerminal && ['heartbeat', 'running'].includes(ejInput.status);
      const ignoredLateJob = Boolean(isRetiredIncoming || isForeignHeartbeat || isRevivingTerminalSameJob);
      // L02: Queuing a new job B while job A is STILL active MUST NOT overwrite active job A — park B in queued_jobs!
      const parkInQueue = Boolean(!ignoredLateJob && !sameJob && prevIsActive && ejInput.status === 'queued');

      let externalJob;
      let nextSteps = Array.isArray(b.step_flow_json) ? b.step_flow_json : [];
      if (ignoredLateJob) {
        externalJob = { ...prevEj };
      } else if (parkInQueue) {
        const existingQueue = Array.isArray(prevEj.queued_jobs) ? prevEj.queued_jobs.filter(q => q?.job_id !== ejInput.job_id) : [];
        existingQueue.push({
          job_id: ejInput.job_id,
          status: 'queued',
          phase: ejInput.phase || null,
          step_id: ejInput.step_id || null,
          command: ejInput.command || null,
          summary: ejInput.summary || '',
          queued_at: nowIso,
        });
        externalJob = {
          ...prevEj,
          queued_jobs: existingQueue.slice(-20),
        };
      } else {
        const retiredSet = new Set(prevRetired);
        if (!sameJob && prevEj.job_id) retiredSet.add(prevEj.job_id);
        const remainingQueue = Array.isArray(prevEj.queued_jobs)
          ? prevEj.queued_jobs.filter(q => q?.job_id !== ejInput.job_id)
          : [];
        const effectiveTtl = ejInput.heartbeat_ttl_sec != null
          ? Number(ejInput.heartbeat_ttl_sec)
          : (sameJob && prevEj.heartbeat_ttl_sec != null ? Number(prevEj.heartbeat_ttl_sec) : null);
        const expiresAt = effectiveTtl != null && activeJobStatuses.includes(ejInput.status)
          ? new Date(Date.now() + effectiveTtl * 1000).toISOString()
          : (sameJob && !terminalJobStatuses.includes(ejInput.status) ? (prevEj.heartbeat_expires_at || null) : null);
        externalJob = {
          job_id: ejInput.job_id,
          status: ejInput.status,
          branch_key: b.branch_key,
          objective_version: Number(workflow.objective_version),
          branch_epoch: Number(b.epoch),
          phase: ejInput.phase !== undefined ? ejInput.phase || null : (sameJob ? prevEj.phase || null : null),
          step_id: ejInput.step_id !== undefined ? (ejInput.step_id || null) : (sameJob ? (prevEj.step_id || null) : null),
          command: ejInput.command !== undefined ? (ejInput.command || null) : (sameJob ? (prevEj.command || null) : null),
          pid: ejInput.pid !== undefined ? ejInput.pid : (sameJob ? (prevEj.pid ?? null) : null),
          exit_code: ejInput.exit_code !== undefined ? ejInput.exit_code : (sameJob ? (prevEj.exit_code ?? null) : null),
          evidence_ref: ejInput.evidence_ref !== undefined ? ejInput.evidence_ref : (sameJob ? (prevEj.evidence_ref || '') : ''),
          summary: ejInput.summary !== undefined ? ejInput.summary : (sameJob ? (prevEj.summary || '') : ''),
          started_at: sameJob && prevEj.started_at ? prevEj.started_at : nowIso,
          updated_at: nowIso,
          retired_job_ids: [...retiredSet].slice(-50),
          ...(remainingQueue.length ? { queued_jobs: remainingQueue } : {}),
          ...(effectiveTtl != null ? { heartbeat_ttl_sec: effectiveTtl } : {}),
          ...(expiresAt ? { heartbeat_expires_at: expiresAt } : {}),
        };
        // K06: Heartbeat refreshes liveness WITHOUT counting as a new step visit!
        if (externalJob.step_id && ['started', 'running'].includes(ejInput.status)) {
          const existingStep = nextSteps.find(s => s.id === externalJob.step_id);
          const alreadyRunningSameJob = Boolean(
            sameJob && existingStep && existingStep.status === 'running' && existingStep.event_id === ejInput.job_id,
          );
          nextSteps = advanceStepFlow(nextSteps, b, {
            stepId: externalJob.step_id,
            status: 'running',
            evidence: ejInput.summary || `外部作业 ${ejInput.job_id} (${ejInput.status})`,
            artifactPath: ejInput.evidence_ref,
            objectiveVersion: workflow.objective_version,
            source: `external_job:${ejInput.job_id}`,
            eventId: ejInput.job_id,
            ...(alreadyRunningSameJob ? { visits: Math.max(1, Number(existingStep.visits || 1)) } : {}),
          });
        }
      }
      const nextRt = {
        ...defaultRuntimeContext(workflow.task_number, b),
        ...(b.runtime_context_json || {}),
        external_job: externalJob,
      };
      if (ignoredLateJob) {
        ensure(
          false,
          'STALE_EXTERNAL_JOB',
          `已拒绝过期/已终止外部作业「${ejInput.job_id}」的晚到回执（当前有效作业为「${prevEj.job_id}」· ${prevEj.status}），防止覆盖新作业`,
          409,
          { current_job_id: prevEj.job_id, current_job_status: prevEj.status },
        );
      }
      // K02: Lost-contact ('stale') or unverified stop -> quarantine active/stopping leases!
      // Confirmed exit ('stopped'/'exited'/'completed'/'verified'/'cancelled', or 'failed' without stop_unverified) -> release matching 'stopping' leases!
      let releasedStopping = [];
      let quarantinedOnStale = [];
      let nextBranchStatusOverride = null;
      let nextQuarantineReason = null;
      if (ejInput.status === 'stale' || ejInput.stop_unverified === true) {
        quarantinedOnStale = await many(
          `UPDATE tuning_leases SET state='quarantined', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND state IN ('active','stopping') RETURNING *`,
          [workflowId, b.branch_key],
          cx,
        );
        if (quarantinedOnStale.length > 0 || existingStopWait?.job_id === ejInput.job_id) {
          nextBranchStatusOverride = 'quarantined';
          nextQuarantineReason = `外部实验作业 ${ejInput.job_id} ${ejInput.status === 'stale' ? '心跳超时失联' : '停机未确认'}，已隔离冻结 ${quarantinedOnStale.length} 张卡位待现场核查`;
          delete nextRt.stop_pending;
          delete nextRt.stop_wait;
          nextRt.stop_unverified = true;
        }
      } else if (isIncomingTerminal && existingStopWait?.job_id === ejInput.job_id) {
        if (existingStopWait.llm_stop_pending) {
          nextRt.stop_wait = { ...existingStopWait, job_id: null, job_stopped_at: nowIso };
        } else {
          const trackedGens = Array.isArray(existingStopWait.lease_generations) ? existingStopWait.lease_generations : [];
          const stoppingLeasesNow = await many(
            `SELECT * FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state='stopping' FOR UPDATE`,
            [workflowId, b.branch_key],
            cx,
          );
          const genMap = new Map(trackedGens.map(g => [String(g.id), Number(g.generation)]));
          const matchedIds = stoppingLeasesNow
            .filter(l => !genMap.size || genMap.get(String(l.id)) === Number(l.generation || 1))
            .map(l => l.id);
          if (matchedIds.length) {
            releasedStopping = await many(
              `UPDATE tuning_leases SET state='released', updated_at=now() WHERE id = ANY($1::uuid[]) AND state='stopping' RETURNING *`,
              [matchedIds],
              cx,
            );
            if (releasedStopping.length) {
              await appendResourceHistory(cx, workflowId, {
                action: 'release_after_external_job_stopped',
                branch_key: b.branch_key,
                server: releasedStopping[0].server_id,
                dies: releasedStopping.map(l => l.die_id),
                note: `外部作业 ${ejInput.job_id} 已确认退出 (${ejInput.status})，正式归还 ${releasedStopping.length} 张停止确认中共享卡位`,
              });
            }
          }
          delete nextRt.stop_pending;
          delete nextRt.stop_wait;
        }
      }
      const remainingLeases = releasedStopping.length
        ? await many(`SELECT id FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state IN ('active','stopping','quarantined')`, [workflowId, b.branch_key], cx)
        : null;
      const clearNodeAfterRelease = Boolean(releasedStopping.length > 0 && remainingLeases && remainingLeases.length === 0);
      const b2 = await one(
        `UPDATE tuning_branches
         SET runtime_context_json=$2, step_flow_json=$3,
             status=COALESCE($4, status),
             quarantine_reason=COALESCE($5, quarantine_reason),
             current_resource_node=CASE WHEN $6 THEN NULL ELSE current_resource_node END,
             updated_at=now()
         WHERE id=$1 RETURNING *`,
        [b.id, JSON.stringify(nextRt), JSON.stringify(nextSteps), nextBranchStatusOverride, nextQuarantineReason, clearNodeAfterRelease],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, quarantinedOnStale.length ? 'branch_quarantined' : 'external_job_update',
        quarantinedOnStale.length
          ? `外部实验作业失联隔离 (${b2.branch_key} · ${ejInput.job_id})：冻结 ${quarantinedOnStale.length} 张卡位`
          : releasedStopping.length
            ? `外部实验作业已确认退出 (${b2.branch_key} · ${ejInput.job_id} · ${ejInput.status})，已归还 ${releasedStopping.length} 张停止确认中卡位`
            : `外部实验作业 (${b2.branch_key} · ${ejInput.job_id}): ${ejInput.status}${ejInput.summary ? ` — ${ejInput.summary.slice(0, 120)}` : ''}`,
        { ...externalJob, released_stopping_count: releasedStopping.length, quarantined_count: quarantinedOnStale.length });
      return { workflow, branch: b2, external_job: externalJob, released_leases: releasedStopping, quarantined_leases: quarantinedOnStale };
    }

    if (action === 'update_runtime_context') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已结项，不可修改运行态上下文', 409);
      const b = await getBranch(String(rawInput.branch_key || ''));
      const rawPatch = rawInput.runtime_context && typeof rawInput.runtime_context === 'object' ? { ...rawInput.runtime_context } : {};
      // L03 & L15: Protected control-plane fields CANNOT be overwritten via raw update_runtime_context!
      for (const protectedKey of ['external_job', 'stop_wait', 'stop_pending', 'stop_unverified', 'first_started_epoch', 'never_started', 'operator_attribution', 'summary_meta', 'structured_summary_meta']) {
        delete rawPatch[protectedKey];
      }
      const nextRt = {
        ...defaultRuntimeContext(workflow.task_number, b),
        ...(b.runtime_context_json || {}),
        ...rawPatch,
      };
      const b2 = await one(
        `UPDATE tuning_branches SET runtime_context_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [b.id, JSON.stringify(nextRt)],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'runtime_context_updated', `更新运行态与中间产物上下文 (${b2.branch_key})`, {
        remote_workdir: nextRt.remote_workdir,
        container_name: nextRt.container_name,
        artifacts_count: Array.isArray(nextRt.intermediate_artifacts) ? nextRt.intermediate_artifacts.length : 0,
      });
      return { workflow, branch: b2 };
    }

    if (action === 'update_branch_config') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      const cfg = z.object({
        title: z.string().trim().min(1).max(160).optional(),
        harness: z.enum(['dsh', 'codex', 'agy']).optional(),
        llm_provider: z.string().trim().max(80).optional(),
        llm_model: z.string().trim().max(120).optional(),
        reasoning_effort: z.string().trim().max(40).optional(),
        project_path: z.string().trim().min(1).max(260).optional(),
        skills: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
        agents_preset_mode: z.enum(['overlay', 'project_write']).optional(),
        agents_preset_text: z.string().max(16000).optional(),
        reopen: z.boolean().optional(),
        withdraw_review: z.boolean().optional(),
        expected_branch_epoch: z.number().int().positive().optional(),
        expected_submission_id: z.string().trim().max(120).optional(),
        expected_objective_version: z.number().int().positive().optional(),
        handoff_reason: z.string().max(400).optional(),
        handoff_reason_code: z.string().trim().max(64).optional(),
        handoff_context_policy: z.string().trim().max(64).optional(),
        preserve_lease: z.boolean().optional(),
        allow_split: z.boolean().optional(),
        max_splits: z.number().int().min(1).max(8).optional(),
        scope_contract: z.string().trim().max(1000).optional(),
        termination_criteria: z.string().trim().max(600).optional(),
        backup_delegates: z.array(backupDelegateSpecSchema).max(6).optional(),
        target_agent_id: z.string().trim().max(80).nullable().optional(),
      }).parse(rawInput);

      const fromHarness = b.harness || 'dsh';
      const nextHarness = cfg.harness || fromHarness;
      const harnessChanged = nextHarness !== fromHarness;
      const agCfg = await resolveBranchAgentChangeTx(b, cfg.target_agent_id);
      const agentChanged = agCfg.changed;
      const sessionResetNeeded = harnessChanged || agentChanged;
      const hasCfgModelInput = cfg.llm_model !== undefined || cfg.llm_provider !== undefined || cfg.reasoning_effort !== undefined;
      const nextLlmProvider = hasCfgModelInput ? String(cfg.llm_provider || '') : (sessionResetNeeded ? '' : String(b.llm_provider || ''));
      const nextLlmModel = hasCfgModelInput ? String(cfg.llm_model || '') : (sessionResetNeeded ? '' : String(b.llm_model || ''));
      const nextReasoningEffort = hasCfgModelInput ? String(cfg.reasoning_effort || '') : (sessionResetNeeded ? '' : String(b.reasoning_effort || ''));
      // I05: Optimistic concurrency lock on update_branch_config — prevent stale edit window from rolling back Harness or overwriting concurrent changes!
      if (cfg.expected_branch_epoch != null) {
        ensure(
          Number(cfg.expected_branch_epoch) === Number(b.epoch),
          'BRANCH_EPOCH_CONFLICT',
          `分支 ${b.branch_key} 已被其他窗口修改至 epoch ${b.epoch}（当前编辑窗口基于 epoch ${cfg.expected_branch_epoch}，当前 Harness=${fromHarness.toUpperCase()}），已阻止静默覆盖；请刷新核对后再保存`,
          409,
          { current_epoch: b.epoch, current_harness: fromHarness, current_title: b.title },
        );
      }
      const nextSkills = cfg.skills && cfg.skills.length ? cfg.skills : (Array.isArray(b.skills_json) && b.skills_json.length ? b.skills_json : [b.skill_ref]);
      const nextMode = cfg.agents_preset_mode || b.agents_preset_mode || 'overlay';
      const nextPreset = cfg.agents_preset_text !== undefined ? cfg.agents_preset_text : (b.agents_preset_text || '');
      const nextProject = cfg.project_path || b.project_path;
      const nextTitle = cfg.title || b.title;
      const isFormalUnready = (b.track === 'track_formal' && !b.design_ready) || (b.status === 'queued' && !b.design_ready && b.track === 'track_formal');
      if (sessionResetNeeded || cfg.reopen) {
        await assertBranchNotQuarantined(cx, workflowId, b, agentChanged ? '切换执行 CodexWeb 实例' : (harnessChanged ? '切换 Harness' : '重新激活分支'));
      }
      // L01 & L04 & L05: Enforce stopping & external job guards on update_branch_config reopen / lease release / harness or agent switch!
      if (cfg.reopen || (sessionResetNeeded && cfg.preserve_lease === false)) {
        await assertBranchNotStopping(cx, workflowId, b, cfg.reopen ? '修改并重新激活分支' : '切换执行环境释放卡位');
      }
      if (sessionResetNeeded && cfg.preserve_lease === false) {
        const ejCfg = inspectExternalJobState(b);
        if (ejCfg.stale) {
          return persistStaleJobQuarantineTx(cx, workflow, actor, b, ejCfg, '修改子任务释放卡位');
        }
        ensure(!ejCfg.active, 'EXTERNAL_JOB_ACTIVE', `分支 ${b.branch_key} 尚有运行中的外部实验作业 ${ejCfg.job_id}，禁止释放卡位`, 409);
      }
      // G03: Unready formal branch CANNOT be reopened into idle/running!
      if (cfg.reopen && isFormalUnready) {
        ensure(
          false,
          'DESIGN_READY_REQUIRED',
          `正式分支 ${b.branch_key} 尚未通过 DESIGN_READY 准入门禁，禁止重新激活或执行；请先完成架构评审并确认 DESIGN_READY`,
          409,
        );
      }
      // G09: Reopening while waiting_review requires explicit withdraw_review=true (and atomically syncs tasks.status + invalidates submission!)
      if (cfg.reopen && workflow.status === 'paused') {
        assertWorkflowExecutable(workflow, null, '重新激活分支');
      }
      if (cfg.reopen && workflow.status === 'waiting_review' && cfg.withdraw_review !== true) {
        ensure(
          false,
          'WAITING_REVIEW_LOCKED',
          '工作流当前处于待独立审核状态，禁止直接重新激活分支；请先点击「撤回送审」或在激活时明确勾选同步撤回送审单',
          409,
        );
      }
      // I06: Inspect live open cross-branch waits JUST LIKE handoff_harness so edit+reopen NEVER overwrites waiting_answer -> idle and drops wakeups!
      const openWaitsCnt = Number((await one(
        `SELECT count(*)::int AS cnt FROM tuning_waits WHERE workflow_id=$1 AND from_branch=$2 AND status='open'`,
        [workflowId, b.branch_key],
        cx,
      ))?.cnt || 0);
      const hasOpenWaits = openWaitsCnt > 0;
      const nextStatus = isFormalUnready
        ? 'queued'
        : hasOpenWaits && !['paused', 'paused_guardrail', 'cancelled', 'completed'].includes(b.status)
          ? 'waiting_answer'
          : cfg.reopen
            ? (hasOpenWaits ? 'waiting_answer' : (harnessChanged && nextHarness === 'dsh' && (workflow.status === 'running' || cfg.withdraw_review) ? 'running' : 'idle'))
            : b.status;

      // Rebuild Skill step flow only if steps were empty; otherwise preserve progress!
      const nextSteps = Array.isArray(b.step_flow_json) && b.step_flow_json.length
        ? b.step_flow_json
        : buildSkillStepFlow({ role: b.role, track: b.track, skills: nextSkills, design_ready: b.design_ready, status: nextStatus });

      const editWs = resolveAmTaskWorkspace({
        baseProjectPath: nextProject,
        role: b.role,
        track: b.track,
        skills: nextSkills,
        taskNumber: workflow.task_number,
        workflowTitle: workflow.title,
      });
      let nextRt = {
        ...defaultRuntimeContext(workflow.task_number, {
          ...b,
          project_path: editWs.project_path,
          session_project_path: editWs.session_project_path,
          task_subdir: editWs.task_subdir,
        }),
        ...(b.runtime_context_json || {}),
        session_project_path: editWs.session_project_path,
        task_subdir: editWs.task_subdir,
        am_category_project: editWs.is_am_managed ? editWs.project_path : null,
      };
      if (cfg.reopen && !isFormalUnready) {
        const wasNeverStartedCfg = b.status === 'queued' || nextRt.never_started === true;
        delete nextRt.never_started;
        delete nextRt.pause_origin;
        if (!nextRt.started_at) nextRt.started_at = new Date().toISOString();
        if (wasNeverStartedCfg) {
          nextRt.first_started_epoch = Number(b.epoch || 1) + 1;
        } else if (nextRt.first_started_epoch == null) {
          nextRt.first_started_epoch = 1;
        }
      }
      let nextHistory = Array.isArray(b.handoff_history_json) ? [...b.handoff_history_json] : [];
      let handoffPack = null;

      if (sessionResetNeeded) {
        const recentEvents = await many(
          `SELECT kind, title, created_at FROM tuning_events WHERE workflow_id=$1 AND (branch_key=$2 OR branch_key IS NULL) ORDER BY id DESC LIMIT 8`,
          [workflowId, b.branch_key],
          cx,
        );
        const cfgPolicy = resolveHandoffPolicy(cfg.handoff_reason_code || 'manual_switch', cfg.handoff_reason || '', cfg.handoff_context_policy || null);
        const defaultSwitchMsg = agentChanged && !harnessChanged
          ? `切换执行 CodexWeb 实例：${agCfg.prevEffName} → ${agCfg.nextEffName}（保留进展与目录契约无感接管）`
          : agentChanged
            ? `${agCfg.prevEffName}/${fromHarness.toUpperCase()} 切换至 ${agCfg.nextEffName}/${nextHarness.toUpperCase()}（无感交接续跑）`
            : `${fromHarness.toUpperCase()} 切换至 ${nextHarness.toUpperCase()}（无感交接续跑）`;
        const hReason = cfg.handoff_reason && !cfg.handoff_reason_code
          ? cfg.handoff_reason
          : (cfg.handoff_reason_code ? cfgPolicy.reasonText : defaultSwitchMsg);
        handoffPack = buildHandoffCapsule(
          workflow,
          workflow.task_number,
          { ...b, title: nextTitle, project_path: editWs.project_path, skills_json: nextSkills, runtime_context_json: nextRt, step_flow_json: nextSteps },
          {
            toHarness: nextHarness,
            reason: hReason,
            reasonCode: cfgPolicy.reasonCode,
            contextPolicy: cfgPolicy.contextPolicy,
            targetProvider: nextLlmProvider,
            targetModel: nextLlmModel,
            targetEffort: nextReasoningEffort,
            preserveLease: cfg.preserve_lease !== false,
            recentEvents,
          },
        );
        nextRt = handoffPack.runtimeContext;
        nextHistory.push({
          handoff_id: handoffPack.capsule.handoff_id,
          ts: handoffPack.capsule.created_at,
          actor_id: actor.id,
          from_harness: fromHarness,
          to_harness: nextHarness,
          ...(agentChanged ? {
            from_agent_id: agCfg.prevEffId,
            from_agent_name: agCfg.prevEffName,
            to_agent_id: agCfg.nextEffId,
            to_agent_name: agCfg.nextEffName,
          } : {}),
          from_llm_model: b.llm_model || null,
          to_llm_model: nextLlmModel || null,
          to_reasoning_effort: nextReasoningEffort || null,
          from_session_id: b.session_id || null,
          from_session_url: b.session_url || null,
          from_tokens_used: Number(b.tokens_used || 0),
          reason_code: cfgPolicy.reasonCode,
          context_policy: cfgPolicy.contextPolicy,
          omitted_for_anti_contamination: cfgPolicy.contextPolicy === 'clean_breakthrough',
          reason: hReason,
          preserve_lease: cfg.preserve_lease !== false,
          preserved_node: b.current_resource_node || null,
          preserved_dies: b.dies_json || [],
          preserved_container: nextRt.container_name || null,
          checkpoint_file: nextRt.checkpoint_file,
          active_step: handoffPack.capsule.skill_step_cursor.active_step?.title || null,
          artifacts_count: (nextRt.intermediate_artifacts || []).length,
        });
      }

      const cwOriginCfg = agCfg.publicOrigin || String(workflow.codexweb_origin || process.env.HUB_CODEXWEB_URL || (hasBuiltinDevCodexWeb ? 'https://172.16.111.100:18788' : '')).replace(/\/+$/, '');
      const syncCfgSid = sessionResetNeeded && nextHarness === 'agy' ? `agy_pending_${workflowId.slice(0, 8)}_${b.branch_key}` : null;
      const syncCfgUrl = sessionResetNeeded && nextHarness === 'agy' ? `${cwOriginCfg}/agy` : null;
      const cfgModelTag = nextLlmModel ? ` · 模型=${nextLlmModel}${nextReasoningEffort ? `/${nextReasoningEffort}` : ''}` : (nextReasoningEffort ? ` · 思考=${nextReasoningEffort}` : '');
      const cfgAgentTag = agentChanged ? ` · CodexWeb ${agCfg.prevEffName} → ${agCfg.nextEffName}` : '';
      const cfgSummary = sessionResetNeeded
        ? `已无感切换${agentChanged ? `实例「${agCfg.nextEffName}」` : ''}${harnessChanged ? ` ${fromHarness.toUpperCase()} → ${nextHarness.toUpperCase()}` : ` (${nextHarness.toUpperCase()})`}${cfgModelTag} 并更新配置（保留算力与中间产物 · Skills=[${nextSkills.join(', ')}]）`
        : `已更新子任务配置：Harness=${nextHarness.toUpperCase()}${cfgModelTag} · Skills=[${nextSkills.join(', ')}] · 预设模式=${nextMode}${cfg.reopen ? '（已重新激活）' : ''}`;
      nextRt = withFreshSummaryMeta(nextRt, { text: cfgSummary, source: sessionResetNeeded ? 'control:handoff_harness' : 'control:update_branch_config', workflow, branch: b });
      const isMasterBr = b.role === 'master' || b.track === 'lead';
      const nextAllowSplit = isMasterBr ? false : (cfg.allow_split !== undefined ? Boolean(cfg.allow_split) : Boolean(b.allow_split));
      const nextMaxSplits = isMasterBr ? 1 : (cfg.max_splits !== undefined ? Math.min(8, Math.max(1, Number(cfg.max_splits))) : Number(b.max_splits || 2));
      const nextScopeContract = cfg.scope_contract !== undefined ? cfg.scope_contract : String(b.scope_contract || '');
      const nextTermCriteria = cfg.termination_criteria !== undefined ? cfg.termination_criteria : String(b.termination_criteria || '');
      let nextBackupEntries = Array.isArray(b.backup_delegates_json) ? b.backup_delegates_json : [];
      let newlyAddedBackups = [];
      if (!isMasterBr && cfg.backup_delegates !== undefined) {
        const primaryOwnerId = b.assignee_member_id || b.delegation_json?.to_member_id || workflow.created_by;
        const normBk = await normalizeBackupDelegates(cx, actor, primaryOwnerId, cfg.backup_delegates, nextBackupEntries);
        nextBackupEntries = normBk.entries;
        newlyAddedBackups = normBk.newlyAdded;
      }
      await syncWorkflowMasterAgentTx(b, agCfg);
      const b2 = await one(
        `UPDATE tuning_branches
         SET title=$2, harness=$3, llm_provider=$17, llm_model=$18, reasoning_effort=$19,
             target_agent_id=$25, target_agent_name=$26, target_agent_kind=$27, target_agent_owner_id=$28,
             project_path=$4, skill_ref=$5, skills_json=$6,
             agents_preset_mode=$7, agents_preset_text=$8, status=$9,
             session_id=CASE WHEN $10 THEN $15 ELSE session_id END,
             session_url=CASE WHEN $10 THEN $16 ELSE session_url END,
             runtime_context_json=$11, handoff_history_json=$12, step_flow_json=$13,
             allow_split=$20, max_splits=$21, scope_contract=$22, termination_criteria=$23, backup_delegates_json=$24,
             epoch=epoch+1, last_summary=$14, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [
          b.id, nextTitle, nextHarness, editWs.project_path, nextSkills[0] || b.skill_ref, JSON.stringify(nextSkills),
          nextMode, nextPreset, nextStatus, sessionResetNeeded,
          JSON.stringify(nextRt), JSON.stringify(nextHistory), JSON.stringify(nextSteps),
          cfgSummary,
          syncCfgSid,
          syncCfgUrl,
          nextLlmProvider,
          nextLlmModel,
          nextReasoningEffort,
          nextAllowSplit,
          nextMaxSplits,
          nextScopeContract,
          nextTermCriteria,
          JSON.stringify(nextBackupEntries),
          agCfg.dbAgentId,
          agCfg.dbAgentName,
          agCfg.dbAgentKind,
          agCfg.dbAgentOwnerId,
        ],
        cx,
      );
      for (const bk of newlyAddedBackups) {
        await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'backup_delegate_invited',
          `已邀请同事 ${bk.member_name} (@${bk.member_id}) 加入子任务 ${b2.branch_key} 的备选并行执行池（主控分裂时自动均分负载）`,
          { delegation_id: bk.delegation_id, member_id: bk.member_id, note: bk.note });
        await notify(cx, workflow.task_id, bk.member_id, 'tuning_backup_delegate_invite', `tuning:bkdel:${workflowId}:${b2.branch_key}:${bk.delegation_id}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          branch_key: b2.branch_key,
          from_member_id: actor.id,
          message: `同事 @${actor.id} 邀请您加入 TASK-${workflow.task_number} 子任务「${b2.branch_key}」的备选并行委派池${bk.note ? `：${bk.note}` : ''}`,
          url: `/tuning/${workflowId}?focus=${encodeURIComponent(b2.branch_key)}`,
        });
      }
      let effectiveWfStatus = workflow.status;
      if (cfg.reopen && workflow.status === 'waiting_review' && cfg.withdraw_review === true) {
        // G09 & H04 & H05: Use the EXACT SAME unified withdrawal helper (validates submission_id + version, syncs tasks.status, and recomputes current_best!)
        await withdrawPendingDeliveryTx(cx, workflow, actor, {
          reason: `因重新激活分支 ${b2.branch_key} 同步撤回待审单`,
          expectedSubmissionId: cfg.expected_submission_id,
          expectedObjectiveVersion: cfg.expected_objective_version,
          branchKey: b2.branch_key,
        });
        effectiveWfStatus = 'running';
      } else if (cfg.reopen && workflow.status === 'completed') {
        ensure(false, 'WORKFLOW_COMPLETED', '工作流已结项，如需重新调优请先修改目标版本开启新一轮', 409);
      }
      if (!isFormalUnready && effectiveWfStatus === 'running' && (nextStatus === 'running' || nextStatus === 'idle' || nextStatus === 'waiting_answer')) {
        if (sessionResetNeeded && handoffPack) {
          await enqueueDispatch(cx, workflow, workflow.task_number, b2, 'handoff_resume', {
            note: `配置无感接续 ${fromHarness.toUpperCase()} → ${nextHarness.toUpperCase()}${cfgAgentTag}`,
            handoff_capsule: handoffPack.capsule,
            handoff_prompt: handoffPack.handoffPrompt,
            // I05 & I06: Only auto_resume when explicitly reopening AND not waiting for cross-branch answers!
            auto_resume: Boolean(cfg.reopen) && nextStatus !== 'waiting_answer',
            dedupe_suffix: 'ho-' + handoffPack.capsule.handoff_id.slice(0, 8),
          });
        } else if (cfg.reopen || nextStatus === 'running') {
          await enqueueDispatch(cx, workflow, workflow.task_number, b2, 'sync_objective', {
            note: `子任务配置更新 (Harness=${nextHarness.toUpperCase()}, Skills=${nextSkills.join(',')})`,
            dedupe_suffix: 'cfg-' + b2.epoch,
          });
        }
      }
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, sessionResetNeeded ? 'harness_handoff' : 'branch_config_updated',
        sessionResetNeeded
          ? `无感切换${agentChanged ? '执行实例与' : ''} Harness：${b2.branch_key} (${fromHarness.toUpperCase()} → ${nextHarness.toUpperCase()}${cfgAgentTag})`
          : `更新子任务 ${b2.branch_key} 配置 (${nextHarness.toUpperCase()} · ${nextSkills.length} Skills)`,
        {
          from_harness: fromHarness,
          harness: nextHarness,
          ...(agentChanged ? { from_agent_id: agCfg.prevEffId, from_agent_name: agCfg.prevEffName, to_agent_id: agCfg.nextEffId, to_agent_name: agCfg.nextEffName } : {}),
          project_path: nextProject,
          skills: nextSkills,
          agents_preset_mode: nextMode,
          reopened: Boolean(cfg.reopen),
          checkpoint_file: handoffPack ? nextRt.checkpoint_file : undefined,
        });
      const cfgPost = {};
      if (agentChanged) {
        if (agCfg.updatedGrant) {
          cfgPost.__postSyncBootstrap = {
            kind: 'branch',
            grant: agCfg.updatedGrant,
            workflow,
            branch: b2,
            projectPath: editWs.project_path,
            taskSubdir: editWs.task_subdir,
            requiredSkills: nextSkills,
            overwriteOutdated: true,
          };
        } else {
          cfgPost.__postOwnerBootstrap = { targetAgentId: agCfg.nextEffId, workflow, branches: [b2] };
        }
        if (Array.isArray(workflow.candidate_resources_json) && workflow.candidate_resources_json.length > 0) {
          cfgPost.__postComputeProvisions = [{ workflowId, branchKey: b2.branch_key, force: true }];
        }
      }
      return { workflow, branch: b2, handoff_capsule: handoffPack?.capsule || null, ...cfgPost };
    }

    if (action === 'add_branch') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已结项，如需新增子任务请先修改目标版本开启新一轮', 409);
      const spec = branchSpecSchema.parse(rawInput.branch || rawInput);
      const exists = await one('SELECT id FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2', [workflowId, spec.branch_key], cx);
      ensure(!exists, 'BRANCH_EXISTS', `分支标识 ${spec.branch_key} 已存在`, 409);
      // I01: Unready track_formal branch ALWAYS starts 'queued' with never_started=true even if workflow is paused!
      // Any track_formal branch added while paused ALSO gets never_started=true until explicitly started!
      const isFormalUnreadyAdd = spec.track === 'track_formal' && !spec.design_ready;
      const initialStatus = isFormalUnreadyAdd
        ? 'queued'
        : (workflow.status === 'paused' ? 'paused' : 'idle');
      const neverStartedAdd = isFormalUnreadyAdd || (workflow.status === 'paused' && spec.track === 'track_formal');
      const skills = spec.skills?.length ? spec.skills : [spec.skill_ref || 'agent-led-inference-tuner'];
      const addWs = resolveAmTaskWorkspace({
        baseProjectPath: spec.project_path,
        role: spec.role,
        track: spec.track,
        skills,
        taskNumber: workflow.task_number,
        workflowTitle: workflow.title,
      });
      const initSteps = buildSkillStepFlow({ role: spec.role, track: spec.track, skills, design_ready: spec.design_ready, status: initialStatus });
      const initRt = {
        ...defaultRuntimeContext(workflow.task_number, {
          ...spec,
          project_path: addWs.project_path,
          session_project_path: addWs.session_project_path,
          task_subdir: addWs.task_subdir,
        }),
        ...(neverStartedAdd ? { never_started: true } : { first_started_epoch: 1 }),
        ...(initialStatus === 'paused' ? { pause_origin: 'added_while_paused' } : {}),
      };
      const addDelToId = String(spec.delegate_to_member_id || '').trim();
      let addDelStatus = 'none';
      let addDelJson = {};
      if (addDelToId) {
        ensure(spec.role !== 'master' && spec.track !== 'lead', 'CANNOT_DELEGATE_MASTER', '主控协调节点不可转让或委派给同事', 400);
        ensure(addDelToId !== actor.id, 'CANNOT_DELEGATE_TO_SELF', '不能将子任务委派给自己，请选择其他同事成员账号', 400);
        const targetMem = await one(`SELECT id, name, role, active FROM members WHERE id=$1`, [addDelToId], cx);
        ensure(targetMem && targetMem.active, 'MEMBER_NOT_FOUND', `未找到有效的同事成员账号：${addDelToId}`, 404);
        addDelStatus = 'pending_acceptance';
        addDelJson = {
          delegation_id: randomUUID(),
          mode: spec.delegation_mode === 'transfer' ? 'transfer' : 'assign',
          from_member_id: actor.id,
          to_member_id: targetMem.id,
          to_member_name: targetMem.name,
          note: String(spec.delegation_note || '').trim().slice(0, 600),
          requested_at: new Date().toISOString(),
          previous_assignee: null,
        };
      }
      const isMasterAdd = spec.role === 'master' || spec.track === 'lead';
      const addAllowSplit = isMasterAdd ? false : (spec.allow_split !== undefined ? Boolean(spec.allow_split) : true);
      const addMaxSplits = isMasterAdd ? 1 : Math.min(8, Math.max(1, Number(spec.max_splits || 2)));
      const primaryAddId = addDelToId || actor.id;
      const { entries: addBackups, newlyAdded: newAddBackups } = isMasterAdd
        ? { entries: [], newlyAdded: [] }
        : await normalizeBackupDelegates(cx, actor, primaryAddId, spec.backup_delegates || [], []);
      let addAgId = null;
      let addAgName = null;
      let addAgKind = null;
      let addAgOwnerId = null;
      const rawAddAg = (!addDelToId && spec.target_agent_id && spec.target_agent_id !== '__inherit__') ? String(spec.target_agent_id).trim() : '';
      if (rawAddAg && rawAddAg !== String(workflow.target_agent_id || 'managed-default')) {
        if (rawAddAg === 'managed-default' && hasBuiltinDevCodexWeb) {
          addAgId = 'managed-default';
          addAgName = '内置托管 CodexWeb（开发预览）';
          addAgKind = 'managed';
          addAgOwnerId = actor.id;
        } else {
          let agRow = await one(`SELECT id, owner_id, name, kind, state FROM agents WHERE id::text=$1 AND owner_id=$2`, [rawAddAg, actor.id], cx);
          if (!agRow && String(workflow.created_by || '') && String(workflow.created_by) !== String(actor.id)) {
            agRow = await one(`SELECT id, owner_id, name, kind, state FROM agents WHERE id::text=$1 AND owner_id=$2`, [rawAddAg, workflow.created_by], cx);
          }
          ensure(agRow, 'AGENT_NOT_OWNED', '新增子任务仅可绑定你自己名下已托管或添加的 CodexWeb 实例', 403);
          ensure(agRow.state === 'ready', 'AGENT_NOT_READY', `所选 CodexWeb 实例「${agRow.name}」当前状态为 ${agRow.state}，尚未就绪`, 409);
          addAgId = agRow.id;
          addAgName = agRow.name;
          addAgKind = agRow.kind;
          addAgOwnerId = agRow.owner_id;
        }
      }
      const b2 = await one(
        `INSERT INTO tuning_branches(
           workflow_id, branch_key, title, role, track, harness, llm_provider, llm_model, reasoning_effort,
           project_path, skill_ref, skills_json,
           agents_preset_mode, agents_preset_text, design_ready, status, dies_json,
           runtime_context_json, step_flow_json, last_summary, delegation_status, delegation_json,
           allow_split, max_splits, scope_contract, termination_criteria, backup_delegates_json,
           target_agent_id, target_agent_name, target_agent_kind, target_agent_owner_id
         )
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31) RETURNING *`,
        [
          workflowId, spec.branch_key, spec.title, spec.role, spec.track, spec.harness || 'dsh',
          spec.llm_provider || '', spec.llm_model || '', spec.reasoning_effort || '',
          addWs.project_path, skills[0] || spec.skill_ref, JSON.stringify(skills),
          spec.agents_preset_mode || 'overlay', spec.agents_preset_text || '',
          spec.design_ready, initialStatus, JSON.stringify(spec.dies || []),
          JSON.stringify(initRt), JSON.stringify(initSteps),
          addDelStatus === 'pending_acceptance'
            ? `新增子任务并已向同事 ${addDelJson.to_member_name} (@${addDelJson.to_member_id}) 发出${addDelJson.mode === 'transfer' ? '转让' : '派发'}邀请，待对方接收并授权其 CodexWeb`
            : initialStatus === 'paused'
              ? `新增子任务节点 (${(spec.harness || 'dsh').toUpperCase()}${addAgName ? ` · ${addAgName}` : ''}${spec.llm_model ? ` · ${spec.llm_model}` : ''})，工作流暂停中待恢复`
              : initialStatus === 'queued'
                ? `新增子任务节点 (${(spec.harness || 'dsh').toUpperCase()}${addAgName ? ` · ${addAgName}` : ''}${spec.llm_model ? ` · ${spec.llm_model}` : ''})，等待 DESIGN_READY 门禁`
                : `新增子任务节点并按 ${(spec.harness || 'dsh').toUpperCase()}${addAgName ? ` · ${addAgName}` : ''}${spec.llm_model ? ` (${spec.llm_model}${spec.reasoning_effort ? `/${spec.reasoning_effort}` : ''})` : ''} 下发（${addWs.session_project_path}）`,
          addDelStatus,
          JSON.stringify(addDelJson),
          addAllowSplit,
          addMaxSplits,
          String(spec.scope_contract || '').trim().slice(0, 1000),
          String(spec.termination_criteria || '').trim().slice(0, 600),
          JSON.stringify(addBackups),
          addAgId,
          addAgName,
          addAgKind,
          addAgOwnerId,
        ],
        cx,
      );
      for (const bk of newAddBackups) {
        await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'backup_delegate_invited',
          `已邀请同事 ${bk.member_name} (@${bk.member_id}) 加入子任务 ${b2.branch_key} 的备选并行执行池`,
          { delegation_id: bk.delegation_id, member_id: bk.member_id, note: bk.note });
        await notify(cx, workflow.task_id, bk.member_id, 'tuning_backup_delegate_invite', `tuning:bkdel:${workflowId}:${b2.branch_key}:${bk.delegation_id}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          branch_key: b2.branch_key,
          from_member_id: actor.id,
          message: `同事 @${actor.id} 邀请您加入 TASK-${workflow.task_number} 子任务「${b2.branch_key}」的备选并行委派池${bk.note ? `：${bk.note}` : ''}`,
          url: `/tuning/${workflowId}?focus=${encodeURIComponent(b2.branch_key)}`,
        });
      }
      if (addDelStatus === 'pending_acceptance') {
        await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'branch_delegation_requested',
          `新增子任务 ${b2.branch_key} 并已向同事 ${addDelJson.to_member_name} (@${addDelJson.to_member_id}) 发起${addDelJson.mode === 'transfer' ? '转让' : '派发'}邀请${addDelJson.note ? `（${addDelJson.note}）` : ''}`,
          addDelJson);
        await notify(cx, workflow.task_id, addDelJson.to_member_id, 'tuning_delegation_invite', `tuning:del:${workflowId}:${b2.branch_key}:${addDelJson.delegation_id}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          branch_key: b2.branch_key,
          from_member_id: actor.id,
          mode: addDelJson.mode,
          message: `同事 @${actor.id} 在 TASK-${workflow.task_number} 新增并向您${addDelJson.mode === 'transfer' ? '转让' : '派发'}子任务「${b2.branch_key}」，请接收并授权您的 CodexWeb`,
          url: `/tuning/${workflowId}?focus=${encodeURIComponent(b2.branch_key)}`,
        });
      } else if (workflow.status === 'running' && initialStatus === 'idle') {
        await enqueueDispatch(cx, workflow, workflow.task_number, b2, 'spawn_session', { note: '新增子任务节点启动' });
      }
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'branch_added', `新增子任务节点 ${b2.branch_key} (${(spec.harness || 'dsh').toUpperCase()})`, {
        harness: spec.harness || 'dsh',
        skills,
        project_path: addWs.project_path,
        session_project_path: addWs.session_project_path,
        ...(addDelStatus === 'pending_acceptance' ? { delegate_to_member_id: addDelJson.to_member_id, delegation_mode: addDelJson.mode } : {}),
      });
      return {
        workflow,
        branch: b2,
        ...(addDelStatus !== 'pending_acceptance' && addWs.is_am_managed
          ? { __postOwnerBootstrap: { targetAgentId: addAgId || workflow.target_agent_id, workflow, branches: [b2] } }
          : {}),
        ...(addDelStatus !== 'pending_acceptance' && Array.isArray(workflow.candidate_resources_json) && workflow.candidate_resources_json.length > 0
          ? { __postComputeProvisions: [{ workflowId, branchKey: b2.branch_key, force: true }] }
          : {}),
      };
    }

    // =========================================================================
    // Cross-Member Subtask Delegation & Authorized CodexWeb Credential Grant (A2A)
    // =========================================================================
    const resolveMemberAgentForGrant = async (memberId, requestedAgentId) => {
      const aid = String(requestedAgentId || '').trim();
      ensure(aid.length > 0, 'AGENT_ID_REQUIRED', '接收并授权时必须选择一个你名下的托管或外部 CodexWeb 实例', 400);
      if (aid === 'managed-default' && hasBuiltinDevCodexWeb) {
        return {
          id: 'managed-default',
          name: '内置托管 CodexWeb（开发预览）',
          kind: 'managed',
          auth_mode: 'managed_sso_proxy',
        };
      }
      const ag = await one(
        `SELECT id, owner_id, name, kind, state, external_url FROM agents WHERE id=$1 AND owner_id=$2`,
        [aid, memberId],
        cx,
      );
      ensure(ag, 'AGENT_NOT_OWNED', '只能授权绑定你自己账户名下托管或添加的 CodexWeb 实例', 403);
      ensure(ag.state === 'ready', 'AGENT_NOT_READY', `所选 CodexWeb 实例「${ag.name}」当前状态为 ${ag.state}，尚未就绪`, 409);
      return {
        id: ag.id,
        name: ag.name,
        kind: ag.kind,
        auth_mode: ag.kind === 'managed' ? 'managed_sso_proxy' : 'external_api_key',
      };
    };

    const revokeGrantTx = async (grantId, revokedBy) => {
      if (!grantId) return null;
      const g = await one(
        `UPDATE tuning_codexweb_grants SET status='revoked', revoked_at=now(), revoked_by=$2
         WHERE id=$1 AND status='active' RETURNING *`,
        [grantId, revokedBy],
        cx,
      );
      if (g && g.agent_id && g.agent_id !== 'managed-default') {
        await cx.query(
          `DELETE FROM agent_access a USING web_sessions s
           WHERE a.session_hash=s.hash AND a.agent_id::text=$1 AND s.member_id<>$2`,
          [g.agent_id, g.grantor_member_id],
        ).catch(() => {});
      }
      return g;
    };

    if (action === 'delegate_branch') {
      assertWorkflowExecutable(workflow, null, '转让或派发子任务给同事');
      const b = await getBranch(String(rawInput.branch_key || ''));
      ensure(b.role !== 'master' && b.track !== 'lead', 'CANNOT_DELEGATE_MASTER', '主控协调节点不可转让，仅支持对推理框架、算子探索、算子融合等子任务模块发起委派或转让', 400);
      await assertBranchNotQuarantined(cx, workflowId, b, '委派子任务给同事');
      await assertBranchNotStopping(cx, workflowId, b, '委派子任务给同事');
      ensure(b.status !== 'cancelled', 'BRANCH_TERMINAL', `分支 ${b.branch_key} 已取消，请先在「修改子任务」中重新激活后再委派给同事`, 409);
      const ejDel = inspectExternalJobState(b);
      ensure(!ejDel.active && !ejDel.stale, 'EXTERNAL_JOB_ACTIVE', `分支 ${b.branch_key} 存在未停机或失联的外部作业，请先确认停机后再转让给同事`, 409);

      const toMemberId = String(rawInput.to_member_id || rawInput.assignee_member_id || '').trim();
      ensure(toMemberId.length > 0, 'TARGET_MEMBER_REQUIRED', '请选择要委派或转让的目标同事成员账号', 400);
      ensure(toMemberId !== actor.id, 'CANNOT_DELEGATE_TO_SELF', '不能将子任务委派给自己，请选择其他同事成员账号', 400);
      const targetMember = await one(`SELECT id, name, role, active FROM members WHERE id=$1`, [toMemberId], cx);
      ensure(targetMember && targetMember.active, 'MEMBER_NOT_FOUND', `未找到有效的同事成员账号：${toMemberId}`, 404);
      // A04: Reverse Duty Separation — block delegating a branch to a colleague who is ALREADY an active/pending overseer covering this branch or the whole workflow!
      const ovConflictDel = await one(
        `SELECT id, scope, status FROM tuning_overseers
         WHERE workflow_id=$1 AND overseer_member_id=$2 AND status IN ('pending_acceptance','active')
           AND (scope='workflow' OR scope=$3) LIMIT 1`,
        [workflowId, targetMember.id, b.branch_key],
        cx,
      );
      ensure(
        !ovConflictDel,
        'DUTY_SEPARATION_CONFLICT',
        `同事 @${targetMember.id} 当前已担任本工作流（范围：${ovConflictDel?.scope === 'workflow' ? '整体工作流' : ovConflictDel?.scope}）的独立监管方，严禁同时承接分支 ${b.branch_key} 的执行任务（请先解绑监管或改派其他同事）`,
        403,
      );
      const mode = rawInput.mode === 'transfer' ? 'transfer' : 'assign';
      const note = String(rawInput.note || '').trim().slice(0, 600);
      const delPayload = {
        delegation_id: randomUUID(),
        mode,
        from_member_id: actor.id,
        to_member_id: targetMember.id,
        to_member_name: targetMember.name,
        note,
        requested_at: new Date().toISOString(),
        previous_assignee: b.assignee_member_id || null,
        reopen_on_accept: b.status === 'completed',
      };
      const b2 = await one(
        `UPDATE tuning_branches
         SET delegation_status='pending_acceptance', delegation_json=$2, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [b.id, JSON.stringify(delPayload)],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'branch_delegation_requested',
        `已向同事 ${targetMember.name} (@${targetMember.id}) 发起子任务${mode === 'transfer' ? '转让' : '派发'}邀请：${b2.branch_key}${note ? `（${note}）` : ''}`,
        delPayload);
      await notify(cx, workflow.task_id, targetMember.id, 'tuning_delegation_invite', `tuning:del:${workflowId}:${b2.branch_key}:${delPayload.delegation_id}`, {
        workflow_id: workflowId,
        task_number: workflow.task_number,
        branch_key: b2.branch_key,
        from_member_id: actor.id,
        mode,
        message: `同事 @${actor.id} 向您${mode === 'transfer' ? '转让' : '派发'}了 TASK-${workflow.task_number} 的子任务「${b2.branch_key}」，请接收并授权您的 CodexWeb 续跑${note ? `：${note}` : ''}`,
        url: `/tuning/${workflowId}?focus=${encodeURIComponent(b2.branch_key)}`,
      });
      return { workflow, branch: b2, delegation: delPayload };
    }

    if (action === 'accept_branch_delegation') {
      assertWorkflowExecutable(workflow, null, '接收同事委派子任务');
      const b = await getBranch(String(rawInput.branch_key || ''));
      ensure(b.delegation_status === 'pending_acceptance' && b.delegation_json?.to_member_id, 'NO_PENDING_DELEGATION', `分支 ${b.branch_key} 当前没有待接收的同事委派邀请`, 409);
      ensure(
        String(b.delegation_json.to_member_id) === String(actor.id),
        'ONLY_INVITED_COLLEAGUE_CAN_ACCEPT',
        `只有被邀请的同事 @${b.delegation_json.to_member_id} 本人才能接收子任务并授权接入其 CodexWeb（当前操作人 @${actor.id}）`,
        403,
      );
      const grantAccess = parseStrictBoolean(rawInput.grant_workflow_access, 'grant_workflow_access');
      ensure(grantAccess === true, 'GRANT_CONSENT_REQUIRED', '接收子任务必须显式勾选 grant_workflow_access=true 以授权工作流自动接入您的 CodexWeb 免登录/API 通道', 400);
      await assertBranchNotQuarantined(cx, workflowId, b, '接收委派子任务');
      await assertBranchNotStopping(cx, workflowId, b, '接收委派子任务');
      const ejAcc = inspectExternalJobState(b);
      ensure(!ejAcc.active && !ejAcc.stale, 'EXTERNAL_JOB_ACTIVE', `分支 ${b.branch_key} 尚有活跃外部作业，待原设备停机后方可接手`, 409);
      // A04: Reverse Duty Separation — also enforce at acceptance time in case colleague joined as overseer after invitation!
      const ovConflictAcc = await one(
        `SELECT id, scope, status FROM tuning_overseers
         WHERE workflow_id=$1 AND overseer_member_id=$2 AND status IN ('pending_acceptance','active')
           AND (scope='workflow' OR scope=$3) LIMIT 1`,
        [workflowId, actor.id, b.branch_key],
        cx,
      );
      ensure(
        !ovConflictAcc,
        'DUTY_SEPARATION_CONFLICT',
        `您 (@${actor.id}) 当前已担任本工作流（范围：${ovConflictAcc?.scope === 'workflow' ? '整体工作流' : ovConflictAcc?.scope}）的独立监管方，不能再接收分支 ${b.branch_key} 的执行委派（请先解绑监管再接手）`,
        403,
      );

      const chosenAgent = await resolveMemberAgentForGrant(actor.id, rawInput.agent_id);
      const nextHarness = rawInput.harness ? z.enum(['dsh', 'codex', 'agy']).parse(rawInput.harness) : (b.harness || 'dsh');
      const amCatForBranch = resolveAmCategoryProject({ role: b.role, track: b.track, skills: b.skills_json });
      const rawNextProj = rawInput.project_path
        ? normalizeSafeProjectPath(rawInput.project_path, amCatForBranch.path)
        : (b.project_path || amCatForBranch.path);
      const delWs = resolveAmTaskWorkspace({
        baseProjectPath: rawNextProj,
        role: b.role,
        track: b.track,
        skills: b.skills_json,
        taskNumber: workflow.task_number,
        workflowTitle: workflow.title,
      });
      const nextProjectPath = delWs.project_path;
      const nextProjectName = String(rawInput.project_name || '').trim().slice(0, 120) || (delWs.is_am_managed ? delWs.category_name : '');
      const autoSyncSkills = rawInput.auto_sync_skills !== false;
      const overwriteOutdated = rawInput.overwrite_outdated !== false;
      if (b.codexweb_grant_id) {
        await revokeGrantTx(b.codexweb_grant_id, actor.id);
      }
      const grantId = randomUUID();
      const grantRow = await one(
        `INSERT INTO tuning_codexweb_grants(id, workflow_id, scope_kind, scope_ref, grantor_member_id, agent_id, agent_name, agent_kind, auth_mode, status, auth_verified, meta_json)
         VALUES($1,$2,'branch',$3,$4,$5,$6,$7,$8,'active',false,$9) RETURNING *`,
        [
          grantId, workflowId, b.branch_key, actor.id, chosenAgent.id, chosenAgent.name, chosenAgent.kind, chosenAgent.auth_mode,
          JSON.stringify({ mode: b.delegation_json.mode || 'assign', from_member_id: b.delegation_json.from_member_id, harness: nextHarness, project_path: nextProjectPath, session_project_path: delWs.session_project_path, task_subdir: delWs.task_subdir }),
        ],
        cx,
      );
      const recentEvents = await many('SELECT * FROM tuning_events WHERE workflow_id=$1 AND (branch_key=$2 OR branch_key IS NULL) ORDER BY id DESC LIMIT 12', [workflowId, b.branch_key], cx);
      const recentExps = await many('SELECT * FROM tuning_experiments WHERE workflow_id=$1 AND branch_key=$2 ORDER BY created_at DESC LIMIT 8', [workflowId, b.branch_key], cx);
      const openWaitsDel = await many(`SELECT * FROM tuning_waits WHERE workflow_id=$1 AND from_branch=$2 AND status='open'`, [workflowId, b.branch_key], cx);
      const bForHandoff = { ...b, project_path: nextProjectPath, session_project_path: delWs.session_project_path, task_subdir: delWs.task_subdir };
      const handoffPack = buildHandoffCapsule(workflow, workflow.task_number, bForHandoff, {
        fromHarness: b.harness || 'dsh',
        toHarness: nextHarness,
        reason: `跨成员 A2A 接手：由 @${actor.id} 通过「${chosenAgent.name}」(${chosenAgent.kind} · ${delWs.session_project_path}) 接手听从主控编排`,
        preserveLease: true,
        recentEvents,
        recentExps,
        openWaits: openWaitsDel,
      });
      const prevDel = b.delegation_json || {};
      const acceptedDel = {
        ...prevDel,
        accepted_by: actor.id,
        accepted_at: new Date().toISOString(),
        agent_id: chosenAgent.id,
        agent_name: chosenAgent.name,
        agent_kind: chosenAgent.kind,
        auth_mode: chosenAgent.auth_mode,
        grant_id: grantId,
        harness: nextHarness,
        project_path: nextProjectPath,
        session_project_path: delWs.session_project_path,
        task_subdir: delWs.task_subdir,
      };
      const nextRt = withFreshSummaryMeta({
        ...(b.runtime_context_json || {}),
        session_project_path: delWs.session_project_path,
        task_subdir: delWs.task_subdir,
        am_category_project: delWs.is_am_managed ? delWs.project_path : null,
        checkpoint_file: handoffPack.capsule.checkpoint_file,
        delegated_a2a: {
          assignee_member_id: actor.id,
          agent_id: chosenAgent.id,
          agent_name: chosenAgent.name,
          agent_kind: chosenAgent.kind,
          auth_mode: chosenAgent.auth_mode,
          grant_id: grantId,
          project_path: nextProjectPath,
          session_project_path: delWs.session_project_path,
          task_subdir: delWs.task_subdir,
          accepted_at: acceptedDel.accepted_at,
        },
      }, {
        text: `已由同事 @${actor.id} 接收并自动接入其 ${chosenAgent.kind === 'managed' ? '托管' : '外部'} CodexWeb「${chosenAgent.name}」(${nextHarness.toUpperCase()} · ${delWs.session_project_path})，A2A 主控协同通道已打通`,
        source: 'control:accept_branch_delegation',
        workflow,
        branch: bForHandoff,
      });
      const isDualWorkflow = workflow.objective_json?.workflow_mode === 'dual_audit';
      const nextLlmProviderAcc = rawInput.llm_provider !== undefined ? String(rawInput.llm_provider || '').trim().slice(0, 80) : (b.llm_provider || '');
      const nextLlmModelAcc = rawInput.llm_model !== undefined ? String(rawInput.llm_model || '').trim().slice(0, 120) : (b.llm_model || '');
      const nextEffortAcc = rawInput.reasoning_effort !== undefined ? String(rawInput.reasoning_effort || '').trim().slice(0, 40) : (b.reasoning_effort || '');
      const reopeningCompleted = b.status === 'completed'
        && workflow.status === 'running'
        && !(b.track === 'track_formal' && !b.design_ready);
      const canRunNow = !isDualWorkflow
        && workflow.status === 'running'
        && (reopeningCompleted || !['paused', 'paused_guardrail', 'queued', 'cancelled', 'completed'].includes(b.status))
        && !(b.track === 'track_formal' && !b.design_ready)
        && openWaitsDel.length === 0;
      const autoStart = rawInput.auto_resume !== false && canRunNow && nextHarness === 'dsh';
      const nextStatus = openWaitsDel.length > 0
        ? 'waiting_answer'
        : (isDualWorkflow ? 'idle' : (autoStart ? 'running' : (reopeningCompleted ? 'idle' : b.status)));
      const b2 = await one(
        `UPDATE tuning_branches
         SET assignee_member_id=$2, delegation_status='accepted', delegation_json=$3,
             target_agent_id=$4, target_agent_name=$5, target_agent_kind=$6, target_agent_owner_id=$2,
             codexweb_grant_id=$7, harness=$8, llm_provider=$13, llm_model=$14, reasoning_effort=$15,
             project_path=$12, status=$9, session_id=NULL, session_url=NULL,
             runtime_context_json=$10, epoch=epoch+1, last_summary=$11, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [
          b.id, actor.id, JSON.stringify(acceptedDel),
          chosenAgent.id, chosenAgent.name, chosenAgent.kind,
          grantId, nextHarness, nextStatus,
          JSON.stringify(nextRt), nextRt.summary_meta.text, nextProjectPath,
          nextLlmProviderAcc, nextLlmModelAcc, nextEffortAcc,
        ],
        cx,
      );
      await cx.query(
        `UPDATE tuning_dispatches SET status='superseded', updated_at=now()
         WHERE workflow_id=$1 AND branch_key=$2 AND status='pending' AND epoch < $3`,
        [workflowId, b2.branch_key, b2.epoch],
      );
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'branch_delegation_accepted',
        `同事 @${actor.id} 已接收子任务 ${b2.branch_key}，关联 Project「${nextProjectPath}」并自动授权工作流接入「${chosenAgent.name}」(${chosenAgent.auth_mode}) 打通 A2A 协同`,
        { grant_id: grantId, agent_id: chosenAgent.id, agent_name: chosenAgent.name, agent_kind: chosenAgent.kind, auth_mode: chosenAgent.auth_mode, harness: nextHarness, project_path: nextProjectPath });
      if (prevDel.delegation_id) {
        await cx.query(`UPDATE notifications SET read_at=COALESCE(read_at, now()) WHERE dedupe=$1`, [`tuning:del:${workflowId}:${b2.branch_key}:${prevDel.delegation_id}`]);
      }
      if (prevDel.from_member_id && prevDel.from_member_id !== actor.id) {
        await notify(cx, workflow.task_id, prevDel.from_member_id, 'tuning_delegation_accepted', `tuning:del_acc:${grantId}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          branch_key: b2.branch_key,
          by_member_id: actor.id,
          message: `同事 @${actor.id} 已接收 TASK-${workflow.task_number} 子任务「${b2.branch_key}」（Project：${nextProjectPath}）并自动授权「${chosenAgent.name}」打通 A2A 续跑`,
          url: `/tuning/${workflowId}?focus=${encodeURIComponent(b2.branch_key)}`,
        });
      }
      // Dual-Audit auto-relay: if Round 1 dev output was already waiting for colleague auditor acceptance, immediately relay it!
      const dualPostPushes = [];
      let dualRelayDisp = null;
      let workflowForResp = workflow;
      if (isDualWorkflow && b2.branch_key === 'audit' && workflow.status === 'running') {
        const curLoop = workflow.objective_json?.dual_loop;
        if (curLoop?.state === 'waiting_accept' && curLoop.pending_dev_output) {
          const rOut = await relayDualAuditTurnTx(cx, workflowId, actor.id, {
            direction: 'dev_to_audit',
            sourceText: curLoop.pending_dev_output,
            forceSend: true,
            triggerSource: 'accept_delegation',
          });
          if (rOut?.dispatch) dualRelayDisp = rOut.dispatch;
          if (rOut?.pushItem) dualPostPushes.push(rOut.pushItem);
          const wfRefreshed = await one(`SELECT * FROM tuning_workflows WHERE id=$1`, [workflowId], cx);
          if (wfRefreshed) workflowForResp = { ...wfRefreshed, task_number: workflow.task_number };
        }
      }
      // Auto-notify lead coordinator that the delegated worker is now online and ready to receive work via tuning_dispatch_branch!
      if (!isDualWorkflow && workflow.status === 'running' && b2.branch_key !== 'lead') {
        const leadBranch = await one(
          `SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key='lead' FOR UPDATE`,
          [workflowId],
          cx,
        );
        if (leadBranch && ['idle', 'running'].includes(leadBranch.status)) {
          const wakeupPrompt = [
            `[AM·TASK-${workflow.task_number} · 同事子任务执行器就位通知]`,
            `同事 @${actor.id} 已正式接收子任务 branch_key="${b2.branch_key}"（${b2.title}），并已自动打通其 ${chosenAgent.kind === 'managed' ? '托管' : '外部'} CodexWeb「${chosenAgent.name}」（Harness=${nextHarness.toUpperCase()} · 目录=${delWs.session_project_path}）。`,
            `请主控严格遵守零代码纯编排原则：不要自己亲自跑该子任务的实机实验或改业务代码，请立即调用 AgentMesh MCP 工具 \`tuning_dispatch_branch(workflow_id="${workflowId}", branch_key="${b2.branch_key}", prompt="...")\` 向「${b2.branch_key}」下发明确的执行指令、约束与期望产出，再通过 \`tuning_status(workflow_id="${workflowId}")\` 跟踪其进展。`,
          ].join('\n');
          await enqueueDispatch(cx, workflow, workflow.task_number, leadBranch, 'dsh_turn', {
            dsh_prompt: wakeupPrompt,
            prompt: wakeupPrompt,
            run_label: `通知主控：@${actor.id} 已就位接手 ${b2.branch_key}`,
            lead_delegation_ready: true,
            steer_now: true,
            dedupe_suffix: 'lead-ready-' + grantId.slice(0, 8),
          });
        }
      }
      const reqSkills = Array.isArray(b2.skills_json) && b2.skills_json.length
        ? b2.skills_json.map(String)
        : [b2.skill_ref || 'agent-led-inference-tuner'];
      return {
        workflow: workflowForResp,
        branch: b2,
        grant: {
          id: grantRow.id,
          scope_kind: grantRow.scope_kind,
          scope_ref: grantRow.scope_ref,
          grantor_member_id: grantRow.grantor_member_id,
          agent_id: grantRow.agent_id,
          agent_name: grantRow.agent_name,
          agent_kind: grantRow.agent_kind,
          auth_mode: grantRow.auth_mode,
          status: grantRow.status,
          granted_at: grantRow.granted_at,
        },
        dispatch: dualRelayDisp,
        ...(dualPostPushes.length ? { __postA2APushes: dualPostPushes } : {}),
        __postGrantVerify: grantRow,
        __postBranchBootstrap: {
          grant: grantRow,
          workflow,
          branch: b2,
          taskNumber: workflow.task_number,
          handoffPack,
          canRunNow,
          autoStart,
          autoSyncSkills,
          overwriteOutdated,
          projectPath: nextProjectPath,
          projectName: nextProjectName,
          taskSubdir: delWs.task_subdir,
          requiredSkills: reqSkills,
        },
      };
    }

    if (action === 'decline_branch_delegation') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      ensure(b.delegation_status === 'pending_acceptance', 'NO_PENDING_DELEGATION', `分支 ${b.branch_key} 当前无待处理的委派邀请`, 409);
      const toId = String(b.delegation_json?.to_member_id || '');
      const fromId = String(b.delegation_json?.from_member_id || '');
      ensure(
        actor.id === toId || actor.id === fromId || actor.id === workflow.created_by || actor.role === 'admin' || actor.role === 'owner',
        'FORBIDDEN',
        '仅被邀请同事、原发起人或工作流负责人可拒绝/撤回委派邀请',
        403,
      );
      const reason = String(rawInput.reason || (actor.id === toId ? '同事暂不接收本次委派' : '发起人撤回委派邀请')).trim().slice(0, 400);
      const nextStatusDel = b.assignee_member_id && b.codexweb_grant_id ? 'accepted' : 'none';
      const b2 = await one(
        `UPDATE tuning_branches SET delegation_status=$2, delegation_json=$3, updated_at=now() WHERE id=$1 RETURNING *`,
        [b.id, nextStatusDel, JSON.stringify({ last_declined: { by: actor.id, reason, at: new Date().toISOString() } })],
        cx,
      );
      if (nextStatusDel === 'none' && !b2.session_id && workflow.status === 'running' && b2.status === 'idle') {
        await enqueueDispatch(cx, workflow, workflow.task_number, b2, 'spawn_session', { note: '委派邀请已退回，切回工作流默认 CodexWeb 启动' });
      }
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'branch_delegation_declined', `子任务 ${b2.branch_key} 委派邀请已${actor.id === toId ? '被同事拒绝' : '撤回'}：${reason}`, { by: actor.id, reason });
      if (b.delegation_json?.delegation_id) {
        await cx.query(`UPDATE notifications SET read_at=COALESCE(read_at, now()) WHERE dedupe=$1`, [`tuning:del:${workflowId}:${b2.branch_key}:${b.delegation_json.delegation_id}`]);
      }
      const counterpartyDecline = actor.id === toId ? fromId : toId;
      if (counterpartyDecline && counterpartyDecline !== actor.id) {
        await notify(cx, workflow.task_id, counterpartyDecline, 'tuning_delegation_declined', `tuning:del_dec:${workflowId}:${b2.branch_key}:${randomUUID().slice(0, 8)}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          branch_key: b2.branch_key,
          by_member_id: actor.id,
          message: `TASK-${workflow.task_number} 子任务「${b2.branch_key}」委派邀请已由 @${actor.id} ${actor.id === toId ? '拒绝' : '撤回'}：${reason}`,
          url: `/tuning/${workflowId}?focus=${encodeURIComponent(b2.branch_key)}`,
        });
      }
      return { workflow, branch: b2 };
    }

    if (action === 'revoke_branch_delegation') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      ensure(b.delegation_status === 'accepted' || b.codexweb_grant_id || b.assignee_member_id, 'NO_ACTIVE_DELEGATION', `分支 ${b.branch_key} 当前未处于同事接手状态`, 409);
      ensure(
        actor.id === b.assignee_member_id || actor.id === workflow.created_by || actor.role === 'admin' || actor.role === 'owner',
        'FORBIDDEN',
        '仅当前接手同事或工作流主控负责人可撤销授权并交回子任务',
        403,
      );
      await assertBranchNotQuarantined(cx, workflowId, b, '撤销同事委派授权');
      await assertBranchNotStopping(cx, workflowId, b, '撤销同事委派授权');
      const ejRev = inspectExternalJobState(b);
      ensure(!ejRev.active && !ejRev.stale, 'EXTERNAL_JOB_ACTIVE', `分支 ${b.branch_key} 存在活跃或失联的外部作业，请先确认停机后再撤销授权交回`, 409);
      const prevAssignee = b.assignee_member_id;
      const prevGrantRow = b.codexweb_grant_id
        ? await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1`, [b.codexweb_grant_id], cx)
        : null;
      const prevSessionPath = b.runtime_context_json?.session_project_path || b.project_path;
      const reason = String(rawInput.reason || '撤销 CodexWeb 访问授权并交回主控工作流').trim().slice(0, 400);
      if (b.codexweb_grant_id) {
        await revokeGrantTx(b.codexweb_grant_id, actor.id);
      }
      const nextRt = { ...(b.runtime_context_json || {}) };
      delete nextRt.delegated_a2a;
      delete nextRt.compute_env;
      const revSummary = `已撤销 @${prevAssignee || '同事'} 的 CodexWeb 授权并交回工作流主控：${reason}`;
      const revRt = withFreshSummaryMeta(nextRt, { text: revSummary, source: 'control:revoke_branch_delegation', workflow, branch: b });
      const b2 = await one(
        `UPDATE tuning_branches
         SET assignee_member_id=NULL, delegation_status='none',
             delegation_json=$2, target_agent_id=NULL, target_agent_name=NULL, target_agent_kind=NULL,
             target_agent_owner_id=NULL, codexweb_grant_id=NULL,
             status=CASE WHEN status='running' THEN 'idle' ELSE status END,
             session_id=NULL, session_url=NULL,
             runtime_context_json=$3, epoch=epoch+1, last_summary=$4, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [b.id, JSON.stringify({ last_revoked: { by: actor.id, prev_assignee: prevAssignee, reason, at: new Date().toISOString() } }), JSON.stringify(revRt), revSummary],
        cx,
      );
      await cx.query(
        `UPDATE tuning_dispatches SET status='superseded', result_json=COALESCE(result_json,'{}'::jsonb)||$3::jsonb, updated_at=now()
         WHERE workflow_id=$1 AND branch_key=$2 AND status='pending'`,
        [workflowId, b2.branch_key, JSON.stringify({ superseded_reason: 'codexweb_grant_revoked', revoked_by: actor.id })],
      );
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'branch_delegation_revoked', revSummary, { prev_assignee: prevAssignee, reason });
      return {
        workflow,
        branch: b2,
        ...(prevGrantRow && prevSessionPath ? {
          __postComputeRevokes: [{ grant: prevGrantRow, sessionProjectPath: prevSessionPath, ownerId: workflow.created_by, agentId: b.target_agent_id || workflow.target_agent_id }],
        } : {}),
      };
    }

    // =========================================================================
    // Independent Colleague Oversight Agent (Critique / Correction / Adversarial Audit)
    // =========================================================================
    const assertValidOverseerColleague = async (memberId, scope) => {
      ensure(memberId && memberId.trim().length > 0, 'OVERSEER_MEMBER_REQUIRED', '必须指定同事账户作为独立监管 Agent 负责人', 400);
      const mem = await one(`SELECT id, name, role, active FROM members WHERE id=$1`, [memberId], cx);
      ensure(mem && mem.active, 'MEMBER_NOT_FOUND', `未找到有效同事账号：${memberId}`, 404);
      ensure(
        mem.id !== workflow.created_by,
        'OVERSEER_MUST_BE_COLLEAGUE',
        `独立监管 Agent 必须来自同事账户，工作流创建者/主控 (@${workflow.created_by}) 严禁绑定自己的 CodexWeb 进行自我监管`,
        403,
      );
      const leadBr = await one(`SELECT assignee_member_id FROM tuning_branches WHERE workflow_id=$1 AND (role='master' OR track='lead') LIMIT 1`, [workflowId], cx);
      if (leadBr?.assignee_member_id) {
        ensure(mem.id !== leadBr.assignee_member_id, 'OVERSEER_MUST_BE_COLLEAGUE', `独立监管 Agent 不能由当前主控负责人 (@${leadBr.assignee_member_id}) 担任`, 403);
      }
      if (scope && scope !== 'workflow') {
        const scBr = await one(`SELECT branch_key, assignee_member_id, delegation_status, delegation_json FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [workflowId, scope], cx);
        ensure(scBr, 'NOT_FOUND', `监管范围指定的子任务分支 ${scope} 不存在`, 404);
        const pendingTo = scBr.delegation_status === 'pending_acceptance' ? String(scBr.delegation_json?.to_member_id || '') : '';
        ensure(
          (!scBr.assignee_member_id || scBr.assignee_member_id !== mem.id) && pendingTo !== mem.id,
          'OVERSEER_MUST_BE_COLLEAGUE',
          `同事 @${mem.id} 当前正是分支 ${scope} 的执行负责人或待接手受托方，不能对自己负责的分支担任独立监管 Agent`,
          403,
        );
      } else {
        // A04: When scope === 'workflow', forbid ANY colleague who is already an assignee (or pending delegatee) of ANY branch in this workflow!
        const conflictAnyBr = await one(
          `SELECT branch_key FROM tuning_branches
           WHERE workflow_id=$1
             AND (assignee_member_id=$2 OR (delegation_status='pending_acceptance' AND delegation_json->>'to_member_id'=$2))
           LIMIT 1`,
          [workflowId, mem.id],
          cx,
        );
        ensure(
          !conflictAnyBr,
          'OVERSEER_MUST_BE_COLLEAGUE',
          `同事 @${mem.id} 当前已担任分支 ${conflictAnyBr?.branch_key} 的执行负责人（或待接手受托方），不可兼任全工作流独立监管（职责分离互斥）`,
          403,
        );
      }
      return mem;
    };

    if (action === 'invite_overseer' || action === 'attach_overseer') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已结项，无法新接入监管 Agent', 409);
      const scope = String(rawInput.scope || 'workflow').trim() || 'workflow';
      const overseerMemberId = action === 'attach_overseer'
        ? actor.id
        : String(rawInput.overseer_member_id || '').trim();
      const mem = await assertValidOverseerColleague(overseerMemberId, scope);
      const validFocus = ['plan_critique', 'efficiency_correction', 'evidence_audit', 'adversarial_test'];
      const focusAreas = Array.isArray(rawInput.focus_areas) && rawInput.focus_areas.length
        ? rawInput.focus_areas.map(String).filter(f => validFocus.includes(f))
        : validFocus;
      const note = String(rawInput.note || '').trim().slice(0, 600);
      const ovId = randomUUID();

      if (action === 'attach_overseer') {
        const grantAccess = parseStrictBoolean(rawInput.grant_workflow_access, 'grant_workflow_access');
        ensure(grantAccess === true, 'GRANT_CONSENT_REQUIRED', '接入监管 Agent 必须显式确认 grant_workflow_access=true 授权工作流访问您的 CodexWeb', 400);
        const chosenAgent = await resolveMemberAgentForGrant(actor.id, rawInput.agent_id);
        const harness = rawInput.harness ? z.enum(['dsh', 'codex', 'agy']).parse(rawInput.harness) : 'dsh';
        const rawOvProj = rawInput.project_path
          ? normalizeSafeProjectPath(rawInput.project_path, AM_PROJECT_CATEGORIES.oversight.path)
          : AM_PROJECT_CATEGORIES.oversight.path;
        const ovSkills = Array.isArray(rawInput.skills) && rawInput.skills.length
          ? rawInput.skills.map(String).filter(Boolean).slice(0, 12)
          : DEFAULT_OVERSIGHT_SKILLS;
        const ovWs = resolveAmTaskWorkspace({
          baseProjectPath: rawOvProj,
          kind: 'oversight',
          skills: ovSkills,
          taskNumber: workflow.task_number,
          workflowTitle: workflow.title,
        });
        const ovProjectPath = ovWs.project_path;
        const ovProjectName = String(rawInput.project_name || '').trim().slice(0, 120) || (ovWs.is_am_managed ? ovWs.category_name : '');
        const autoMode = rawInput.auto_mode !== false;
        const maxDebate = Math.min(8, Math.max(1, Number(rawInput.max_auto_debate_rounds ?? 3)));
        const autoCooldown = Math.min(3600, Math.max(0, Number(rawInput.auto_cooldown_sec ?? 20)));
        const autoSyncSkills = rawInput.auto_sync_skills !== false;
        const overwriteOutdated = rawInput.overwrite_outdated !== false;
        const initState = {
          auto_cooldown_sec: autoCooldown,
          seen_triggers: [],
          auto_triggers_count: 0,
          session_project_path: ovWs.session_project_path,
          task_subdir: ovWs.task_subdir,
          am_category_project: ovWs.is_am_managed ? ovWs.project_path : null,
        };
        const grantId = randomUUID();
        const grantRow = await one(
          `INSERT INTO tuning_codexweb_grants(id, workflow_id, scope_kind, scope_ref, grantor_member_id, agent_id, agent_name, agent_kind, auth_mode, status, auth_verified, meta_json)
           VALUES($1,$2,'oversight',$3,$4,$5,$6,$7,$8,'active',false,$9) RETURNING *`,
          [grantId, workflowId, ovId, actor.id, chosenAgent.id, chosenAgent.name, chosenAgent.kind, chosenAgent.auth_mode, JSON.stringify({ scope, harness, project_path: ovProjectPath, session_project_path: ovWs.session_project_path, task_subdir: ovWs.task_subdir })],
          cx,
        );
        const ov = await one(
          `INSERT INTO tuning_overseers(id, workflow_id, overseer_member_id, invited_by, scope, focus_areas_json, status, agent_id, agent_name, agent_kind, harness, project_path, skills_json, auto_mode, max_auto_debate_rounds, auto_state_json, codexweb_grant_id, note)
           VALUES($1,$2,$3,$4,$5,$6,'active',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
          [ovId, workflowId, mem.id, actor.id, scope, JSON.stringify(focusAreas), chosenAgent.id, chosenAgent.name, chosenAgent.kind, harness, ovProjectPath, JSON.stringify(ovSkills), autoMode, maxDebate, JSON.stringify(initState), grantId, note],
          cx,
        );
        await emitTuningEvent(cx, workflow, actor.id, null, 'overseer_attached',
          `独立监管 Agent 已接入：同事 ${mem.name} (@${mem.id}) 授权「${chosenAgent.name}」(${harness.toUpperCase()} · ${ovProjectPath}) 监管范围「${scope === 'workflow' ? '整体工作流' : scope}」${autoMode ? ' · 自主 A2A 监管已开启' : ''}`,
          { overseer_id: ov.id, overseer_member_id: mem.id, scope, agent_id: chosenAgent.id, agent_name: chosenAgent.name, agent_kind: chosenAgent.kind, project_path: ovProjectPath, auto_mode: autoMode, focus_areas: focusAreas });
        if (workflow.created_by && workflow.created_by !== actor.id) {
          await notify(cx, workflow.task_id, workflow.created_by, 'tuning_oversight_accepted', `tuning:ov_att:${ov.id}`, {
            workflow_id: workflowId,
            task_number: workflow.task_number,
            overseer_id: ov.id,
            by_member_id: actor.id,
            message: `同事 @${actor.id} 已主动接入 TASK-${workflow.task_number} 独立监管 Agent「${chosenAgent.name}」（Project：${ovProjectPath}，范围：${scope === 'workflow' ? '全工作流' : scope}）`,
            url: `/tuning/${workflowId}?tab=oversight`,
          });
        }
        const expCntRow = await one(`SELECT count(*)::int AS cnt FROM tuning_experiments WHERE workflow_id=$1 AND objective_version=$2`, [workflowId, workflow.objective_version], cx);
        const shouldAutoInit = Boolean(
          workflow.status === 'running'
          && autoMode
          && (rawInput.auto_initial_review === true || (rawInput.auto_initial_review !== false && Number(expCntRow?.cnt || 0) > 0)),
        );
        return {
          workflow,
          overseer: ov,
          __postGrantVerify: grantRow,
          __postOverseerBootstrap: {
            grant: grantRow,
            workflow,
            overseer: ov,
            projectPath: ovProjectPath,
            projectName: ovProjectName,
            taskSubdir: ovWs.task_subdir,
            requiredSkills: ovSkills,
            autoSyncSkills,
            overwriteOutdated,
            shouldAutoInit,
          },
        };
      }

      const ov = await one(
        `INSERT INTO tuning_overseers(id, workflow_id, overseer_member_id, invited_by, scope, focus_areas_json, status, note)
         VALUES($1,$2,$3,$4,$5,$6,'pending_acceptance',$7) RETURNING *`,
        [ovId, workflowId, mem.id, actor.id, scope, JSON.stringify(focusAreas), note],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, null, 'overseer_invited',
        `已邀请同事 ${mem.name} (@${mem.id}) 接入独立监管 Agent（范围：${scope === 'workflow' ? '整体工作流' : scope}）`,
        { overseer_id: ov.id, overseer_member_id: mem.id, scope, focus_areas: focusAreas, note });
      await notify(cx, workflow.task_id, mem.id, 'tuning_oversight_invite', `tuning:ov:${workflowId}:${ov.id}`, {
        workflow_id: workflowId,
        task_number: workflow.task_number,
        overseer_id: ov.id,
        scope,
        from_member_id: actor.id,
        message: `同事 @${actor.id} 邀请您在 TASK-${workflow.task_number} 接入独立监管 Agent（范围：${scope === 'workflow' ? '全工作流' : scope}），监督目标计划、纠偏低效工作并开展对抗测试${note ? `：${note}` : ''}`,
        url: `/tuning/${workflowId}?tab=oversight`,
      });
      return { workflow, overseer: ov };
    }

    if (action === 'accept_overseer') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已结项，监管邀请已失效', 409);
      const ovId = String(rawInput.overseer_id || '').trim();
      const ov = await one(`SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [ovId, workflowId], cx);
      ensure(ov, 'NOT_FOUND', '未找到指定的监管邀请', 404);
      ensure(ov.status === 'pending_acceptance', 'INVALID_STATE', `监管邀请当前状态为 ${ov.status}，无法重复接收`, 409);
      ensure(String(ov.overseer_member_id) === String(actor.id), 'ONLY_INVITED_COLLEAGUE_CAN_ACCEPT', `仅被邀请的监管同事 @${ov.overseer_member_id} 本人可接受邀请并绑定其 CodexWeb`, 403);
      await assertValidOverseerColleague(actor.id, ov.scope);
      const grantAccess = parseStrictBoolean(rawInput.grant_workflow_access, 'grant_workflow_access');
      ensure(grantAccess === true, 'GRANT_CONSENT_REQUIRED', '接受监管邀请必须显式确认 grant_workflow_access=true 以授权工作流自动调用您的 CodexWeb', 400);
      const chosenAgent = await resolveMemberAgentForGrant(actor.id, rawInput.agent_id);
      const harness = rawInput.harness ? z.enum(['dsh', 'codex', 'agy']).parse(rawInput.harness) : 'dsh';
      const rawOvProjAcc = rawInput.project_path
        ? normalizeSafeProjectPath(rawInput.project_path, AM_PROJECT_CATEGORIES.oversight.path)
        : (ov.project_path && isAmCategoryPath(ov.project_path) ? ov.project_path : AM_PROJECT_CATEGORIES.oversight.path);
      const ovSkills = Array.isArray(rawInput.skills) && rawInput.skills.length
        ? rawInput.skills.map(String).filter(Boolean).slice(0, 12)
        : (Array.isArray(ov.skills_json) && ov.skills_json.length ? ov.skills_json.map(String) : DEFAULT_OVERSIGHT_SKILLS);
      const ovWsAcc = resolveAmTaskWorkspace({
        baseProjectPath: rawOvProjAcc,
        kind: 'oversight',
        skills: ovSkills,
        taskNumber: workflow.task_number,
        workflowTitle: workflow.title,
      });
      const ovProjectPath = ovWsAcc.project_path;
      const ovProjectName = String(rawInput.project_name || '').trim().slice(0, 120) || (ovWsAcc.is_am_managed ? ovWsAcc.category_name : '');
      const autoMode = rawInput.auto_mode !== false;
      const maxDebate = Math.min(8, Math.max(1, Number(rawInput.max_auto_debate_rounds ?? ov.max_auto_debate_rounds ?? 3)));
      const autoCooldown = Math.min(3600, Math.max(0, Number(rawInput.auto_cooldown_sec ?? 20)));
      const autoSyncSkills = rawInput.auto_sync_skills !== false;
      const overwriteOutdated = rawInput.overwrite_outdated !== false;
      const initState = {
        ...(ov.auto_state_json || {}),
        auto_cooldown_sec: autoCooldown,
        seen_triggers: [],
        auto_triggers_count: 0,
        session_project_path: ovWsAcc.session_project_path,
        task_subdir: ovWsAcc.task_subdir,
        am_category_project: ovWsAcc.is_am_managed ? ovWsAcc.project_path : null,
      };
      const grantId = randomUUID();
      const grantRow = await one(
        `INSERT INTO tuning_codexweb_grants(id, workflow_id, scope_kind, scope_ref, grantor_member_id, agent_id, agent_name, agent_kind, auth_mode, status, auth_verified, meta_json)
         VALUES($1,$2,'oversight',$3,$4,$5,$6,$7,$8,'active',false,$9) RETURNING *`,
        [grantId, workflowId, ov.id, actor.id, chosenAgent.id, chosenAgent.name, chosenAgent.kind, chosenAgent.auth_mode, JSON.stringify({ scope: ov.scope, harness, project_path: ovProjectPath, session_project_path: ovWsAcc.session_project_path, task_subdir: ovWsAcc.task_subdir })],
        cx,
      );
      const ov2 = await one(
        `UPDATE tuning_overseers
         SET status='active', agent_id=$2, agent_name=$3, agent_kind=$4, harness=$5, project_path=$7, skills_json=$8,
             auto_mode=$9, max_auto_debate_rounds=$10, auto_state_json=$11, codexweb_grant_id=$6, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [ov.id, chosenAgent.id, chosenAgent.name, chosenAgent.kind, harness, grantId, ovProjectPath, JSON.stringify(ovSkills), autoMode, maxDebate, JSON.stringify(initState)],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, null, 'overseer_accepted',
        `同事 @${actor.id} 已接受监管邀请，关联 Project「${ovProjectPath}」并授权接入「${chosenAgent.name}」(${chosenAgent.auth_mode}) 开展独立批判与对抗测试${autoMode ? '（自主 A2A 监管已开启）' : ''}`,
        { overseer_id: ov2.id, agent_id: chosenAgent.id, agent_name: chosenAgent.name, agent_kind: chosenAgent.kind, auth_mode: chosenAgent.auth_mode, harness, project_path: ovProjectPath, auto_mode: autoMode });
      await cx.query(`UPDATE notifications SET read_at=COALESCE(read_at, now()) WHERE dedupe=$1`, [`tuning:ov:${workflowId}:${ov.id}`]);
      if (ov.invited_by && ov.invited_by !== actor.id) {
        await notify(cx, workflow.task_id, ov.invited_by, 'tuning_oversight_accepted', `tuning:ov_acc:${ov2.id}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          overseer_id: ov2.id,
          by_member_id: actor.id,
          message: `同事 @${actor.id} 已接受 TASK-${workflow.task_number} 独立监管邀请并接入「${chosenAgent.name}」（Project：${ovProjectPath}）`,
          url: `/tuning/${workflowId}?tab=oversight`,
        });
      }
      const expCntRow = await one(`SELECT count(*)::int AS cnt FROM tuning_experiments WHERE workflow_id=$1 AND objective_version=$2`, [workflowId, workflow.objective_version], cx);
      const shouldAutoInit = Boolean(
        workflow.status === 'running'
        && autoMode
        && (rawInput.auto_initial_review === true || (rawInput.auto_initial_review !== false && Number(expCntRow?.cnt || 0) > 0)),
      );
      return {
        workflow,
        overseer: ov2,
        __postGrantVerify: grantRow,
        __postOverseerBootstrap: {
          grant: grantRow,
          workflow,
          overseer: ov2,
          projectPath: ovProjectPath,
          projectName: ovProjectName,
          taskSubdir: ovWsAcc.task_subdir,
          requiredSkills: ovSkills,
          autoSyncSkills,
          overwriteOutdated,
          shouldAutoInit,
        },
      };
    }

    if (action === 'configure_overseer') {
      const ovId = String(rawInput.overseer_id || '').trim();
      const ov = await one(`SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [ovId, workflowId], cx);
      ensure(ov, 'NOT_FOUND', '未找到指定的监管 Agent', 404);
      ensure(
        actor.id === ov.overseer_member_id || actor.id === workflow.created_by || actor.role === 'admin' || actor.role === 'owner',
        'FORBIDDEN',
        '仅监管同事本人或工作流负责人可调整自主监管配置',
        403,
      );
      const nextAutoMode = rawInput.auto_mode !== undefined ? parseStrictBoolean(rawInput.auto_mode, 'auto_mode') : Boolean(ov.auto_mode);
      const nextMaxDebate = rawInput.max_auto_debate_rounds !== undefined
        ? Math.min(8, Math.max(1, Number(rawInput.max_auto_debate_rounds)))
        : Number(ov.max_auto_debate_rounds || 3);
      const validFocus = ['plan_critique', 'efficiency_correction', 'evidence_audit', 'adversarial_test'];
      const nextFocus = Array.isArray(rawInput.focus_areas) && rawInput.focus_areas.length
        ? rawInput.focus_areas.map(String).filter(f => validFocus.includes(f))
        : (ov.focus_areas_json || validFocus);
      const nextProj = rawInput.project_path
        ? normalizeSafeProjectPath(rawInput.project_path, ov.project_path || 'projects/推理框架优化')
        : (ov.project_path || 'projects/推理框架优化');
      const prevState = ov.auto_state_json && typeof ov.auto_state_json === 'object' ? { ...ov.auto_state_json } : {};
      if (rawInput.auto_cooldown_sec !== undefined) {
        prevState.auto_cooldown_sec = Math.min(3600, Math.max(0, Number(rawInput.auto_cooldown_sec)));
      }
      if (rawInput.trigger_policy !== undefined) {
        prevState.trigger_policy = z.enum(['key_inflections', 'every_best']).parse(rawInput.trigger_policy);
      }
      let supersededAutoCount = 0;
      if (nextAutoMode === false) {
        if (String(actor.id) !== String(ov.overseer_member_id)) {
          await assertOverseerNotHoldingPendingCloseoutTx(cx, workflow, ov.id, '关闭自主监管模式');
        }
        // A13 Q05: Turning off auto_mode MUST immediately supersede pending auto-triggered dispatches and clear queued triggers!
        prevState.pending_triggers = [];
        prevState.pending_digest = [];
        const ovBranchKey = `oversight:${ov.id.slice(0, 12)}`;
        const supRows = await many(
          `UPDATE tuning_dispatches
           SET status='superseded',
               result_json=COALESCE(result_json, '{}'::jsonb) || $3::jsonb,
               updated_at=now()
           WHERE workflow_id=$1 AND branch_key=$2 AND status='pending'
             AND COALESCE((payload_json->'extra'->>'auto_triggered')::boolean, false) = true
           RETURNING id`,
          [workflowId, ovBranchKey, JSON.stringify({ superseded_reason: 'overseer_manual_only', superseded_by: actor.id, superseded_at: new Date().toISOString() })],
          cx,
        );
        supersededAutoCount = supRows.length;
        if (String(actor.id) === String(ov.overseer_member_id)) {
          await updateCloseoutOversightReviewTx(cx, workflowId, ov.id, (prev) => {
            if (!prev || !['queued', 'in_flight', 'pending'].includes(String(prev.status || ''))) return null;
            return {
              ...prev,
              status: 'manual_required',
              reason: 'review_not_completed',
              updated_at: new Date().toISOString(),
            };
          }, { expectedObjectiveVersion: Number(workflow.objective_version || 1) });
        }
      }
      const ov2 = await one(
        `UPDATE tuning_overseers
         SET auto_mode=$2, max_auto_debate_rounds=$3, focus_areas_json=$4, project_path=$5, auto_state_json=$6, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [ov.id, nextAutoMode, nextMaxDebate, JSON.stringify(nextFocus), nextProj, JSON.stringify(prevState)],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, null, 'overseer_configured',
        `已更新监管 Agent (@${ov.overseer_member_id}) 配置：自主 A2A=${nextAutoMode ? '开启' : '仅手动'} · 触发策略=${prevState.trigger_policy || 'key_inflections'} · 最大交锋轮数=${nextMaxDebate} · Project=${nextProj}${supersededAutoCount ? `（已作废 ${supersededAutoCount} 条待执行自动审查）` : ''}`,
        { overseer_id: ov.id, auto_mode: nextAutoMode, trigger_policy: prevState.trigger_policy || 'key_inflections', max_auto_debate_rounds: nextMaxDebate, project_path: nextProj, focus_areas: nextFocus, superseded_auto_count: supersededAutoCount });
      return { workflow, overseer: ov2, superseded_auto_count: supersededAutoCount };
    }

    if (action === 'dual_control') {
      ensure(workflow.objective_json?.workflow_mode === 'dual_audit', 'NOT_DUAL_AUDIT', '仅双核对抗审计模式支持 dual_control 操作', 400);
      const subAction = String(rawInput.sub_action || 'update').trim();
      const obj = workflow.objective_json && typeof workflow.objective_json === 'object' ? { ...workflow.objective_json } : {};
      const curLoop = obj.dual_loop && typeof obj.dual_loop === 'object' ? { ...obj.dual_loop } : null;
      ensure(curLoop, 'LOOP_NOT_CONFIGURED', '未找到双核对抗审计闭环配置', 400);

      if (subAction === 'pause') {
        const nextLoop = {
          ...curLoop,
          enabled: false,
          state: 'paused',
          last_error: null,
          last_summary: `第 ${curLoop.round}/${curLoop.max_rounds} 轮 · 已手动暂停交替闭环`,
        };
        obj.dual_loop = nextLoop;
        const wf2 = await one(`UPDATE tuning_workflows SET status='paused', objective_json=$2, updated_at=now() WHERE id=$1 RETURNING *`, [workflowId, JSON.stringify(obj)], cx);
        await cx.query(`UPDATE tuning_dispatches SET status='superseded', updated_at=now() WHERE workflow_id=$1 AND status='pending'`, [workflowId]);
        await emitTuningEvent(cx, workflow, actor.id, null, 'dual_audit_paused', nextLoop.last_summary, { round: curLoop.round });
        return { workflow: wf2, dual_loop: nextLoop };
      }

      if (subAction === 'update') {
        const nextMax = rawInput.max_rounds !== undefined
          ? Math.min(200, Math.max(Number(curLoop.round || 1), Math.trunc(Number(rawInput.max_rounds) || curLoop.max_rounds)))
          : Number(curLoop.max_rounds || 5);
        const nextLoop = {
          ...curLoop,
          max_rounds: nextMax,
          audit_prompt: typeof rawInput.audit_prompt === 'string' && rawInput.audit_prompt.trim() ? rawInput.audit_prompt.trim().slice(0, 16000) : curLoop.audit_prompt,
          fix_prompt: typeof rawInput.fix_prompt === 'string' && rawInput.fix_prompt.trim() ? rawInput.fix_prompt.trim().slice(0, 16000) : curLoop.fix_prompt,
          pass_marker: typeof rawInput.pass_marker === 'string' && rawInput.pass_marker.trim() ? rawInput.pass_marker.trim().slice(0, 64) : (curLoop.pass_marker || '[AUDIT_PASS]'),
          blocked_marker: typeof rawInput.blocked_marker === 'string' && rawInput.blocked_marker.trim() ? rawInput.blocked_marker.trim().slice(0, 64) : (curLoop.blocked_marker || '[AUDIT_BLOCKED]'),
        };
        obj.dual_loop = nextLoop;
        const wf2 = await one(`UPDATE tuning_workflows SET objective_json=$2, updated_at=now() WHERE id=$1 RETURNING *`, [workflowId, JSON.stringify(obj)], cx);
        await emitTuningEvent(cx, workflow, actor.id, null, 'dual_audit_updated', `已更新双核对抗审计协议（最大轮次=${nextMax} · 通过标记=${nextLoop.pass_marker}）`, { max_rounds: nextMax });
        return { workflow: wf2, dual_loop: nextLoop };
      }

      if (subAction === 'resume') {
        const lastHist = Array.isArray(curLoop.history) && curLoop.history.length ? curLoop.history[curLoop.history.length - 1] : null;
        const targetPhase = (rawInput.phase === 'waiting_audit' || rawInput.phase === 'waiting_dev')
          ? rawInput.phase
          : (curLoop.state === 'waiting_accept' ? 'waiting_dev' : (lastHist?.to === 'audit' ? 'waiting_audit' : 'waiting_dev'));
        const nextMax = rawInput.max_rounds !== undefined
          ? Math.min(200, Math.max(Number(curLoop.round || 1), Math.trunc(Number(rawInput.max_rounds) || curLoop.max_rounds)))
          : (curLoop.state === 'max_rounds' ? Math.min(200, Number(curLoop.max_rounds || 5) + 3) : Number(curLoop.max_rounds || 5));
        const nextLoop = {
          ...curLoop,
          enabled: true,
          state: targetPhase,
          max_rounds: nextMax,
          last_error: null,
          last_summary: targetPhase === 'waiting_audit'
            ? `第 ${curLoop.round}/${nextMax} 轮 · 已恢复交替闭环，等待审计方完成`
            : `第 ${curLoop.round}/${nextMax} 轮 · 已恢复交替闭环，等待开发方完成`,
        };
        obj.dual_loop = nextLoop;
        const wf2 = await one(`UPDATE tuning_workflows SET status='running', objective_json=$2, updated_at=now() WHERE id=$1 RETURNING *`, [workflowId, JSON.stringify(obj)], cx);
        await cx.query(`UPDATE tuning_branches SET status='idle', updated_at=now() WHERE workflow_id=$1 AND status IN ('paused','completed')`, [workflowId]);
        await emitTuningEvent(cx, workflow, actor.id, null, 'dual_audit_resumed', nextLoop.last_summary, { phase: targetPhase, max_rounds: nextMax });
        // If user resumes from max_rounds / blocked / paused and latest audit output is ready to send back (or dev output ready to send to audit), optionally kick off right away when requested
        if (rawInput.relay_if_ready === true) {
          const dir = targetPhase === 'waiting_audit' ? 'audit_to_dev' : 'dev_to_audit';
          const srcKey = dir === 'dev_to_audit' ? 'dev' : 'audit';
          const srcBr = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [workflowId, srcKey], cx);
          const txt = String(srcBr?.runtime_context_json?.last_full_reply || srcBr?.last_summary || '').trim();
          if (txt) {
            const rOut = await relayDualAuditTurnTx(cx, workflowId, actor.id, { direction: dir, sourceText: txt, forceSend: true, triggerSource: 'resume_relay' });
            return { workflow: wf2, dual_loop: rOut?.loop || nextLoop, dispatch: rOut?.dispatch || null, ...(rOut?.pushItem ? { __postA2APushes: [rOut.pushItem] } : {}) };
          }
        }
        return { workflow: wf2, dual_loop: nextLoop };
      }

      if (subAction === 'relay_now') {
        const direction = (rawInput.direction === 'dev_to_audit' || rawInput.direction === 'audit_to_dev')
          ? rawInput.direction
          : (curLoop.state === 'waiting_audit' ? 'audit_to_dev' : 'dev_to_audit');
        const srcKey = direction === 'dev_to_audit' ? 'dev' : 'audit';
        const srcBr = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [workflowId, srcKey], cx);
        ensure(srcBr, 'NOT_FOUND', `未找到 ${srcKey} 分支`, 404);
        ensure(srcBr.status !== 'running', 'BRANCH_RUNNING', `${srcKey === 'dev' ? '开发方' : '审计方'}仍在执行中，请等待本轮完成后交接`, 409);
        const sourceText = String(rawInput.override_text || srcBr.runtime_context_json?.last_full_reply || srcBr.last_summary || '').trim();
        ensure(sourceText.length >= 2, 'EMPTY_OUTPUT', `${srcKey === 'dev' ? '开发方' : '审计方'}暂无可转发的回复内容`, 400);
        const rOut = await relayDualAuditTurnTx(cx, workflowId, actor.id, {
          direction,
          sourceText,
          forceSend: rawInput.force_send === true,
          triggerSource: 'manual_relay',
        });
        ensure(rOut?.ok, 'RELAY_SKIPPED', `交接未触发（${rOut?.skipped || '未知原因'}）`, 409);
        const wf2 = await one(`SELECT * FROM tuning_workflows WHERE id=$1`, [workflowId], cx);
        return { workflow: wf2, dual_loop: rOut.loop, dispatch: rOut.dispatch || null, ...(rOut.pushItem ? { __postA2APushes: [rOut.pushItem] } : {}) };
      }

      if (subAction === 'nudge') {
        const targetKey = rawInput.target === 'audit' ? 'audit' : 'dev';
        const promptText = String(rawInput.prompt || '').trim();
        ensure(promptText.length >= 2, 'PROMPT_REQUIRED', '请输入要发送的补充指令或人工拍板说明', 400);
        const targetBr = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2 FOR UPDATE`, [workflowId, targetKey], cx);
        ensure(targetBr, 'NOT_FOUND', `未找到 ${targetKey} 角色`, 404);
        ensure(targetBr.delegation_status !== 'pending_acceptance', 'DELEGATION_PENDING', '受邀审计同事尚未接收邀请，暂无法向审计方发消息', 409);
        const fullPrompt = `[人工补充指令 · 来自 @${actor.id} · 第 ${curLoop.round}/${curLoop.max_rounds} 轮]\n${promptText}`;
        const disp = await enqueueDispatch(cx, workflow, workflow.task_number, targetBr, 'dsh_turn', {
          dual_audit_relay: true,
          dual_round: curLoop.round,
          dual_direction: `human_nudge_${targetKey}`,
          dsh_prompt: fullPrompt,
          prompt: fullPrompt,
          run_label: `人工指令 · ${targetKey === 'dev' ? '开发方' : '审计方'}`,
          dedupe_suffix: `dual-nudge-${targetKey}-${Date.now().toString(36)}`,
        });
        let grantForPush = null;
        if (targetBr.codexweb_grant_id) {
          grantForPush = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [targetBr.codexweb_grant_id], cx);
        }
        const nextLoop = {
          ...curLoop,
          enabled: true,
          state: targetKey === 'dev' ? 'waiting_dev' : 'waiting_audit',
          last_error: null,
          last_summary: `第 ${curLoop.round}/${curLoop.max_rounds} 轮 · 已向${targetKey === 'dev' ? '开发方' : '审计方'}发送人工指令并继续闭环`,
        };
        obj.dual_loop = nextLoop;
        const wf2 = await one(`UPDATE tuning_workflows SET status='running', objective_json=$2, updated_at=now() WHERE id=$1 RETURNING *`, [workflowId, JSON.stringify(obj)], cx);
        await cx.query(`UPDATE tuning_branches SET status='running', updated_at=now() WHERE id=$1`, [targetBr.id]);
        await emitTuningEvent(cx, workflow, actor.id, targetKey, 'dual_audit_nudged', `已向${targetKey === 'dev' ? '开发方' : '审计方'}下发人工补充指令：${promptText.slice(0, 120)}`, { target: targetKey, dispatch_id: disp?.id || null });
        return { workflow: wf2, dual_loop: nextLoop, dispatch: disp, ...(disp && grantForPush ? { __postA2APushes: [{ grant: grantForPush, dispatch: disp }] } : {}) };
      }

      if (subAction === 'complete') {
        const note = String(rawInput.note || '人工确认双核对抗审计成果并验收结项').trim().slice(0, 400);
        const nextLoop = {
          ...curLoop,
          enabled: false,
          state: curLoop.state === 'passed' ? 'passed' : 'completed',
          last_summary: `已人工验收结项：${note}`,
        };
        obj.dual_loop = nextLoop;
        const dualBrsForRel = await many(`SELECT branch_key FROM tuning_branches WHERE workflow_id=$1`, [workflowId], cx);
        for (const rbr of dualBrsForRel) {
          await releaseBranchLeases(cx, workflowId, rbr.branch_key);
        }
        const wf2 = await one(`UPDATE tuning_workflows SET status='completed', stage='completed', objective_json=$2, updated_at=now() WHERE id=$1 RETURNING *`, [workflowId, JSON.stringify(obj)], cx);
        await cx.query(`UPDATE tuning_branches SET status='completed', updated_at=now() WHERE workflow_id=$1`, [workflowId]);
        await cx.query(`UPDATE tasks SET status='done', updated_at=now() WHERE id=$1`, [workflow.task_id]);
        await emitTuningEvent(cx, workflow, actor.id, null, 'dual_audit_completed', `双核对抗审计任务已验收结项：${note}`, { round: curLoop.round, note });
        return { workflow: wf2, dual_loop: nextLoop };
      }

      ensure(false, 'INVALID_SUB_ACTION', `不支持的 dual_control 子动作：${subAction}`, 400);
    }

    if (action === 'switch_overseer_runtime') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已结项，无法切换监管 Harness 或模型', 409);
      const ovId = String(rawInput.overseer_id || '').trim();
      const ov = await one(`SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [ovId, workflowId], cx);
      ensure(ov && ov.status === 'active', 'OVERSEER_NOT_ACTIVE', '未找到已激活的独立监管 Agent', 404);
      const isSelfOverseer = String(actor.id) === String(ov.overseer_member_id);
      const isLeadOrAdmin = String(actor.id) === String(workflow.created_by) || ['admin', 'owner'].includes(String(actor.role || ''));
      ensure(isSelfOverseer || isLeadOrAdmin, 'FORBIDDEN', '仅监管同事本人、工作流负责人或管理员可切换监管 Harness / 模型', 403);

      const prevHarness = String(ov.harness || 'dsh');
      const nextHarness = rawInput.harness ? z.enum(['dsh', 'codex', 'agy']).parse(rawInput.harness) : prevHarness;
      const nextLlmProvider = rawInput.llm_provider !== undefined ? String(rawInput.llm_provider || '').trim().slice(0, 80) : String(ov.auto_state_json?.llm_provider || '');
      const nextLlmModel = rawInput.llm_model !== undefined ? String(rawInput.llm_model || '').trim().slice(0, 120) : String(ov.auto_state_json?.llm_model || '');
      const nextEffort = rawInput.reasoning_effort !== undefined ? String(rawInput.reasoning_effort || '').trim().slice(0, 40) : String(ov.auto_state_json?.reasoning_effort || '');
      const switchReason = String(rawInput.switch_reason || 'quota_exhausted').trim().slice(0, 60);
      const switchNote = String(rawInput.switch_note || '').trim().slice(0, 400);
      const triggerReviewNow = rawInput.trigger_review_now === true;

      let nextAgentId = ov.agent_id;
      let nextAgentName = ov.agent_name;
      let nextAgentKind = ov.agent_kind;
      let nextGrantId = ov.codexweb_grant_id;
      let newGrantRow = null;
      const requestedAgentId = rawInput.agent_id ? String(rawInput.agent_id).trim() : '';
      const changingInstance = Boolean(requestedAgentId && requestedAgentId !== String(ov.agent_id || ''));
      if (changingInstance) {
        ensure(
          isSelfOverseer,
          'ONLY_OVERSEER_CAN_CHANGE_INSTANCE',
          `出于隐私与授权边界保护，仅监管同事 @${ov.overseer_member_id} 本人可切换至其名下另一台 CodexWeb 实例；负责人可直接在其已授权的当前实例「${ov.agent_name}」内切换 Codex / AGY / DSH 与模型。`,
          403,
        );
        const chosenAgent = await resolveMemberAgentForGrant(actor.id, requestedAgentId);
        if (ov.codexweb_grant_id) {
          await revokeGrantTx(ov.codexweb_grant_id, actor.id);
        }
        nextGrantId = randomUUID();
        newGrantRow = await one(
          `INSERT INTO tuning_codexweb_grants(id, workflow_id, scope_kind, scope_ref, grantor_member_id, agent_id, agent_name, agent_kind, auth_mode, status, auth_verified, meta_json)
           VALUES($1,$2,'oversight',$3,$4,$5,$6,$7,$8,'active',false,$9) RETURNING *`,
          [nextGrantId, workflowId, ov.id, actor.id, chosenAgent.id, chosenAgent.name, chosenAgent.kind, chosenAgent.auth_mode, JSON.stringify({ scope: ov.scope, harness: nextHarness, project_path: ov.project_path })],
          cx,
        );
        nextAgentId = chosenAgent.id;
        nextAgentName = chosenAgent.name;
        nextAgentKind = chosenAgent.kind;
      }

      const harnessOrInstanceChanged = nextHarness !== prevHarness || changingInstance;
      const prevState = ov.auto_state_json && typeof ov.auto_state_json === 'object' ? { ...ov.auto_state_json } : {};
      prevState.llm_provider = nextLlmProvider;
      prevState.llm_model = nextLlmModel;
      prevState.reasoning_effort = nextEffort;
      delete prevState.pending_async_review;
      const reasonLabels = {
        quota_exhausted: '旧 Agent 额度/余额不足',
        breakthrough: '遇到瓶颈寻求突破（洁净视角交接）',
        gateway_error: '原 Harness 连接或执行异常',
        manual: '手动切换',
      };
      const reasonLabel = reasonLabels[switchReason] || switchReason;
      if (harnessOrInstanceChanged) {
        const openFinds = await many(
          `SELECT title, severity, status, target_scope FROM tuning_oversight_findings WHERE workflow_id=$1 AND overseer_id=$2 AND objective_version=$3 AND status IN ('open','acknowledged') ORDER BY created_at DESC LIMIT 6`,
          [workflowId, ov.id, workflow.objective_version],
          cx,
        );
        const handoffLines = switchReason === 'breakthrough'
          ? [
              `【监管 Harness 无感交接 · 洁净视角突破 (${prevHarness.toUpperCase()} → ${nextHarness.toUpperCase()})】`,
              `切换原因：${reasonLabel}${switchNote ? `（${switchNote}）` : ''}。为避免旧上下文定势污染，仅同步当前未闭环发现摘要，请以全新独立视角开展批判与对抗测试。`,
              openFinds.length ? `未闭环发现 (${openFinds.length})：${openFinds.map(f => `[${f.severity}] ${f.title}`).join('；')}` : '当前无未闭环发现。',
            ]
          : [
              `【监管 Harness 无感交接 (${prevHarness.toUpperCase()} → ${nextHarness.toUpperCase()})】`,
              `切换原因：${reasonLabel}${switchNote ? `（${switchNote}）` : ''}。历史审计记录与已登记纠偏发现完整保留，请从当前状态无缝续接独立监管。`,
              ov.last_review_summary ? `上一任 (${prevHarness.toUpperCase()}) 最近摘要：${String(ov.last_review_summary).slice(0, 320)}` : '',
              openFinds.length ? `待跟进未闭环发现 (${openFinds.length})：${openFinds.map(f => `[${f.severity}/${f.status}] ${f.title}`).join('；')}` : '',
            ];
        prevState.pending_handoff_note = handoffLines.filter(Boolean).join('\n');
        prevState.switch_history = [
          ...(Array.isArray(prevState.switch_history) ? prevState.switch_history : []).slice(-9),
          {
            at: new Date().toISOString(),
            by: actor.id,
            from_harness: prevHarness,
            to_harness: nextHarness,
            from_agent_id: ov.agent_id,
            to_agent_id: nextAgentId,
            model: nextLlmModel || null,
            effort: nextEffort || null,
            reason: switchReason,
            note: switchNote || null,
          },
        ];
        const ovBranchKey = `oversight:${ov.id.slice(0, 12)}`;
        await cx.query(
          `UPDATE tuning_dispatches
           SET status='superseded',
               result_json=COALESCE(result_json,'{}'::jsonb)||$3::jsonb,
               updated_at=now()
           WHERE workflow_id=$1 AND branch_key=$2 AND status='pending'`,
          [workflowId, ovBranchKey, JSON.stringify({ superseded_reason: 'overseer_harness_switched', from_harness: prevHarness, to_harness: nextHarness, by: actor.id })],
        );
      }

      const ov2 = await one(
        `UPDATE tuning_overseers
         SET harness=$2,
             agent_id=$3,
             agent_name=$4,
             agent_kind=$5,
             codexweb_grant_id=$6,
             session_id=CASE WHEN $7::boolean THEN NULL ELSE session_id END,
             session_url=CASE WHEN $7::boolean THEN NULL ELSE session_url END,
             auto_state_json=$8,
             updated_at=now()
         WHERE id=$1 RETURNING *`,
        [ov.id, nextHarness, nextAgentId, nextAgentName, nextAgentKind, nextGrantId, harnessOrInstanceChanged, JSON.stringify(prevState)],
        cx,
      );
      const modelDesc = nextLlmModel ? ` · ${nextLlmModel}${nextEffort ? ` (${nextEffort})` : ''}` : '';
      await emitTuningEvent(cx, workflow, actor.id, null, 'overseer_runtime_switched',
        `已切换独立监管 Agent (@${ov.overseer_member_id}) 执行通道：${prevHarness.toUpperCase()} → ${nextHarness.toUpperCase()}${modelDesc}（实例：${nextAgentName} · 原因：${reasonLabel}）`,
        { overseer_id: ov.id, from_harness: prevHarness, to_harness: nextHarness, agent_id: nextAgentId, llm_model: nextLlmModel || null, reasoning_effort: nextEffort || null, switch_reason: switchReason });

      if (!isSelfOverseer) {
        await notify(cx, workflow.task_id, ov.overseer_member_id, 'tuning_oversight_switched', `tuning:ov_sw:${ov.id}:${Date.now()}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          overseer_id: ov.id,
          by_member_id: actor.id,
          message: `@${actor.id} 已将 TASK-${workflow.task_number} 中您的监管 Agent 从 ${prevHarness.toUpperCase()} 切换为 ${nextHarness.toUpperCase()}${modelDesc}（实例「${nextAgentName}」 · ${reasonLabel}）`,
          url: `/tuning/${workflowId}?tab=oversight`,
        });
      }

      let immediateDisp = null;
      let grantForPush = newGrantRow;
      if (triggerReviewNow && workflow.status === 'running') {
        if (!grantForPush && ov2.codexweb_grant_id) {
          grantForPush = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [ov2.codexweb_grant_id], cx);
        }
        if (grantForPush) {
          immediateDisp = await enqueueOversightReviewTx(cx, workflow, ov2, grantForPush, {
            actorId: actor.id,
            focus: String(rawInput.review_focus || 'evidence_audit'),
            targetScope: ov2.scope || 'workflow',
            customNote: switchNote || `已切换至 ${nextHarness.toUpperCase()}，请接续审查当前最新进展。`,
            triggerKind: 'manual',
            autoTriggered: false,
            autoApplyVerdict: true,
            autoDispatchChallenge: true,
            includeVerdictProtocol: true,
          });
        }
      }
      return {
        workflow,
        overseer: ov2,
        dispatch: immediateDisp,
        ...(newGrantRow ? { __postGrantVerify: newGrantRow } : {}),
        ...(immediateDisp && grantForPush ? { __postA2APushes: [{ grant: grantForPush, dispatch: immediateDisp }] } : {}),
      };
    }

    if (action === 'sync_bootstrap') {
      const targetKind = rawInput.overseer_id ? 'oversight' : 'branch';
      if (targetKind === 'oversight') {
        const ov = await one(`SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2`, [String(rawInput.overseer_id || ''), workflowId], cx);
        ensure(ov && ov.status === 'active' && ov.codexweb_grant_id, 'OVERSEER_NOT_ACTIVE', '监管 Agent 未激活或未授权 CodexWeb', 409);
        const grant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [ov.codexweb_grant_id], cx);
        ensure(grant, 'CODEXWEB_GRANT_REVOKED', '监管同事的 CodexWeb 授权已撤销', 403);
        const reqSkills = Array.isArray(ov.skills_json) && ov.skills_json.length ? ov.skills_json.map(String) : DEFAULT_OVERSIGHT_SKILLS;
        const ovWsSync = resolveAmTaskWorkspace({
          baseProjectPath: rawInput.project_path || ov.project_path || AM_PROJECT_CATEGORIES.oversight.path,
          kind: 'oversight',
          skills: reqSkills,
          taskNumber: workflow.task_number,
          workflowTitle: workflow.title,
        });
        return {
          workflow,
          overseer: ov,
          __postSyncBootstrap: { kind: 'oversight', grant, workflow, overseer: ov, projectPath: ovWsSync.project_path, taskSubdir: ovWsSync.task_subdir, requiredSkills: reqSkills, overwriteOutdated: true },
        };
      }
      const b = await getBranch(String(rawInput.branch_key || ''));
      ensure(b.codexweb_grant_id && b.delegation_status === 'accepted', 'NO_ACTIVE_DELEGATION', `分支 ${b.branch_key} 当前未处于同事授权接手状态`, 409);
      const grant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [b.codexweb_grant_id], cx);
      ensure(grant, 'CODEXWEB_GRANT_REVOKED', '分支授权已撤销', 403);
      const reqSkills = Array.isArray(b.skills_json) && b.skills_json.length ? b.skills_json.map(String) : [b.skill_ref || 'agent-led-inference-tuner'];
      const brWsSync = resolveAmTaskWorkspace({
        baseProjectPath: rawInput.project_path || b.project_path || resolveAmCategoryProject({ role: b.role, track: b.track, skills: reqSkills }).path,
        role: b.role,
        track: b.track,
        skills: reqSkills,
        taskNumber: workflow.task_number,
        workflowTitle: workflow.title,
      });
      return {
        workflow,
        branch: b,
        __postSyncBootstrap: { kind: 'branch', grant, workflow, branch: b, projectPath: brWsSync.project_path, taskSubdir: brWsSync.task_subdir, requiredSkills: reqSkills, overwriteOutdated: true },
      };
    }

    if (action === 'decline_overseer' || action === 'revoke_overseer') {
      const ovId = String(rawInput.overseer_id || '').trim();
      const ov = await one(`SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [ovId, workflowId], cx);
      ensure(ov, 'NOT_FOUND', '未找到指定的监管 Agent', 404);
      ensure(
        actor.id === ov.overseer_member_id || actor.id === workflow.created_by || actor.role === 'admin' || actor.role === 'owner',
        'FORBIDDEN',
        '仅监管同事本人或工作流负责人可拒绝/解绑监管 Agent',
        403,
      );
      if (action === 'revoke_overseer' && actor.id !== ov.overseer_member_id) {
        const openBlk = await one(
          `SELECT count(*)::int AS cnt FROM tuning_oversight_findings
           WHERE workflow_id=$1 AND overseer_id=$2 AND objective_version=$3 AND severity='blocker' AND status IN ('open','acknowledged')`,
          [workflowId, ov.id, workflow.objective_version],
          cx,
        );
        ensure(
          Number(openBlk?.cnt || 0) === 0,
          'OVERSIGHT_BLOCKER_OPEN',
          `该监管同事在当前目标 v${workflow.objective_version} 下尚有 ${openBlk.cnt} 项未关闭阻断发现，主控禁止通过解绑监管 Agent 绕过阻断；请整改并由监管同事复核关闭`,
          409,
        );
        await assertOverseerNotHoldingPendingCloseoutTx(cx, workflow, ov.id, '解绑监管 Agent');
      }
      if (ov.codexweb_grant_id) {
        await revokeGrantTx(ov.codexweb_grant_id, actor.id);
      }
      const nextSt = action === 'decline_overseer' ? 'declined' : 'revoked';
      const ov2 = await one(`UPDATE tuning_overseers SET status=$2, updated_at=now() WHERE id=$1 RETURNING *`, [ov.id, nextSt], cx);
      const ovBranchKey = `oversight:${ov.id.slice(0, 12)}`;
      await cx.query(
        `UPDATE tuning_dispatches SET status='superseded', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND status='pending'`,
        [workflowId, ovBranchKey],
      );
      await emitTuningEvent(cx, workflow, actor.id, null, action === 'decline_overseer' ? 'overseer_declined' : 'overseer_revoked',
        `独立监管 Agent (@${ov.overseer_member_id}) 已${action === 'decline_overseer' ? '拒绝邀请' : '解绑并撤销 CodexWeb 授权'}`,
        { overseer_id: ov.id, by: actor.id });
      return { workflow, overseer: ov2 };
    }

    if (action === 'trigger_oversight_review') {
      assertWorkflowExecutable(workflow, null, '唤起监管 Agent 批判与对抗审查', { allowWaitingReview: true });
      const ovId = String(rawInput.overseer_id || '').trim();
      const ov = await one(`SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [ovId, workflowId], cx);
      ensure(ov, 'NOT_FOUND', '未找到指定的监管 Agent', 404);
      ensure(ov.status === 'active' && ov.codexweb_grant_id, 'OVERSEER_NOT_ACTIVE', '该监管 Agent 尚未经同事接受并授权接入 CodexWeb', 409);
      const grant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [ov.codexweb_grant_id], cx);
      ensure(grant, 'CODEXWEB_GRANT_REVOKED', '监管同事的 CodexWeb 访问授权已撤销，无法唤起审查', 403);
      const focus = z.enum(['plan_critique', 'efficiency_correction', 'evidence_audit', 'adversarial_test', 'verification_recheck']).default('adversarial_test').parse(rawInput.focus || 'adversarial_test');
      const targetScope = String(rawInput.target_scope || ov.scope || 'workflow').trim() || 'workflow';
      const customNote = String(rawInput.prompt || rawInput.note || '').trim().slice(0, 800);
      const reqId = String(rawInput.request_id || randomUUID().slice(0, 8)).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20);
      const autoApplyVerdict = rawInput.auto_apply_verdict !== false;
      const autoDispatchChallenge = rawInput.auto_dispatch_challenge === true;
      const includeVerdictProtocol = rawInput.include_verdict_protocol !== false && (autoDispatchChallenge || !customNote.includes('50字内'));
      const disp = await enqueueOversightReviewTx(cx, workflow, ov, grant, {
        actorId: actor.id,
        focus,
        targetScope,
        customNote,
        requestId: reqId,
        triggerKind: 'manual',
        closeoutMeta: workflow.closeout_json?.status === 'completed'
          && workflow.closeout_json.oversight_review?.reviews?.[ov.id]
          ? workflow.closeout_json.oversight_review : null,
        autoTriggered: false,
        autoApplyVerdict,
        autoDispatchChallenge,
        includeVerdictProtocol,
      });
      return { workflow, overseer: ov, dispatch: disp, __postA2APush: { grant, dispatch: disp } };
    }

    if (action === 'submit_oversight_finding') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已结项，无法追加新的监管发现', 409);
      const ovId = String(rawInput.overseer_id || '').trim();
      const ov = await one(`SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [ovId, workflowId], cx);
      ensure(ov, 'NOT_FOUND', '未找到指定的监管 Agent', 404);
      ensure(ov.status === 'active', 'OVERSEER_NOT_ACTIVE', '监管 Agent 未激活，无法提交发现', 409);
      ensure(String(ov.overseer_member_id) === String(actor.id), 'OVERSEER_ONLY_SUBMIT', `仅监管同事 @${ov.overseer_member_id} 本人可代表该监管 Agent 提交结构化批判/对抗发现`, 403);
      const fIn = z.object({
        target_scope: z.string().trim().min(1).max(60).default(ov.scope || 'workflow'),
        category: z.enum(['plan_critique', 'efficiency_correction', 'evidence_audit', 'adversarial_test']),
        severity: z.enum(['blocker', 'warning', 'advice']),
        title: z.string().trim().min(3).max(160),
        critique: z.string().trim().min(6).max(2000),
        recommended_action: z.string().trim().max(800).default(''),
        evidence_ref: z.string().trim().max(400).default(''),
      }).parse(rawInput);
      if (fIn.target_scope !== 'workflow') {
        const scB = await one(`SELECT branch_key FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [workflowId, fIn.target_scope], cx);
        ensure(scB, 'NOT_FOUND', `目标分支 ${fIn.target_scope} 不存在`, 404);
      }
      const finding = await one(
        `INSERT INTO tuning_oversight_findings(id, workflow_id, overseer_id, overseer_member_id, objective_version, target_scope, category, severity, title, critique, recommended_action, evidence_ref, status, authored_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'open','human_override') RETURNING *`,
        [
          randomUUID(), workflowId, ov.id, actor.id, Number(workflow.objective_version || 1),
          fIn.target_scope, fIn.category, fIn.severity, fIn.title, fIn.critique, fIn.recommended_action, fIn.evidence_ref,
        ],
        cx,
      );
      await cx.query(
        `UPDATE tuning_overseers SET last_review_at=now(), last_review_summary=$2, updated_at=now() WHERE id=$1`,
        [ov.id, `[${fIn.severity.toUpperCase()}] ${fIn.title}：${fIn.critique.slice(0, 260)}`],
      );
      await emitTuningEvent(cx, workflow, actor.id, fIn.target_scope === 'workflow' ? null : fIn.target_scope, 'oversight_finding_submitted',
        `独立监管发现 [${fIn.severity === 'blocker' ? '阻断级' : fIn.severity === 'warning' ? '纠偏警告' : '改进建议'}] ${fIn.title} (@${actor.id} · 人工介入 · v${workflow.objective_version})`,
        { finding_id: finding.id, overseer_id: ov.id, category: fIn.category, severity: fIn.severity, target_scope: fIn.target_scope, authored_by: 'human_override' });
      const alertTargets = new Set([workflow.created_by].filter(Boolean));
      if (fIn.target_scope !== 'workflow') {
        const scRow = await one(`SELECT assignee_member_id FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [workflowId, fIn.target_scope], cx);
        if (scRow?.assignee_member_id) alertTargets.add(scRow.assignee_member_id);
      }
      for (const uid of alertTargets) {
        if (uid === actor.id) continue;
        await notify(cx, workflow.task_id, uid, 'tuning_oversight_finding', `tuning:ov_find:${finding.id}:${uid}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          finding_id: finding.id,
          severity: fIn.severity,
          by_member_id: actor.id,
          message: `独立监管 @${actor.id} 提交了 [${fIn.severity === 'blocker' ? '阻断级·拦截送审' : fIn.severity === 'warning' ? '纠偏警告' : '改进建议'}]「${fIn.title}」（TASK-${workflow.task_number}）`,
          url: `/tuning/${workflowId}?tab=oversight`,
        });
      }
      // A01: If a blocker is submitted while the workflow is already in waiting_review, bounce it back to running immediately!
      const wfAfterFind = (fIn.severity === 'blocker' && workflow.status === 'waiting_review')
        ? await bounceWaitingReviewOnBlockerTx(cx, workflow, actor.id, finding)
        : workflow;
      return { workflow: wfAfterFind, finding };
    }

    if (action === 'lead_close_non_blocker_finding') {
      const fId = String(rawInput.finding_id || '').trim();
      const finding = await one(`SELECT * FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [fId, workflowId], cx);
      ensure(finding, 'NOT_FOUND', '未找到指定的监管发现', 404);
      ensure(finding.severity !== 'blocker', 'BLOCKER_REQUIRES_OVERSEER', '阻断级监管发现不可由主控单方闭环，须提交整改说明由独立监管复核关闭', 409);
      ensure(['open', 'acknowledged'].includes(finding.status), 'INVALID_STATE', `监管发现当前已处于 ${finding.status} 状态`, 409);
      const dec = rawInput.decision === 'dismiss' ? 'dismiss' : 'accept';
      const response = String(rawInput.response || '').trim().slice(0, 1200);
      ensure(response.length >= 4, 'RESPONSE_REQUIRED', '请填写至少 4 字的处置或裁决说明', 400);
      const nextStatus = dec === 'dismiss' ? 'dismissed' : 'resolved';
      const resolvedMode = dec === 'dismiss' ? 'lead_mcp_dismissed' : 'lead_mcp_accepted';
      const f2 = await one(
        `UPDATE tuning_oversight_findings
         SET status=$2,
             lead_response=$3,
             responded_by=$4,
             responded_at=now(),
             resolution_note=$3,
             resolved_by=$4,
             resolved_at=now(),
             resolved_mode=$5,
             updated_at=now()
         WHERE id=$1 RETURNING *`,
        [finding.id, nextStatus, response, actor.id, resolvedMode],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, finding.target_scope === 'workflow' ? null : finding.target_scope, 'oversight_finding_resolved',
        `主控已${dec === 'dismiss' ? '驳回并闭环' : '采纳并闭环'}非阻断监管发现「${finding.title}」(${actor.id})：${response.slice(0, 140)}`,
        { finding_id: finding.id, severity: finding.severity, status: nextStatus, resolved_mode: resolvedMode });
      if (finding.overseer_member_id && finding.overseer_member_id !== actor.id) {
        await notify(cx, workflow.task_id, finding.overseer_member_id, 'tuning_oversight_resolved', `tuning:ov_res:${finding.id}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          finding_id: finding.id,
          by_member_id: actor.id,
          message: `主控 @${actor.id} 已对您在 TASK-${workflow.task_number} 提交的${finding.severity === 'warning' ? '纠偏警告' : '改进建议'}「${finding.title}」登记${dec === 'dismiss' ? '驳回说明' : '采纳闭环'}`,
          url: `/tuning/${workflowId}?tab=oversight`,
        });
      }
      return { workflow, finding: f2 };
    }

    if (action === 'respond_oversight_finding') {
      const fId = String(rawInput.finding_id || '').trim();
      const finding = await one(`SELECT * FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [fId, workflowId], cx);
      ensure(finding, 'NOT_FOUND', '未找到指定的监管发现', 404);
      ensure(['open', 'acknowledged'].includes(finding.status), 'INVALID_STATE', `监管发现当前已处于 ${finding.status} 状态`, 409);
      const response = String(rawInput.response || rawInput.lead_response || '').trim().slice(0, 1200);
      ensure(response.length >= 4, 'RESPONSE_REQUIRED', '请填写至少 4 字的整改或回应说明', 400);
      const f2 = await one(
        `UPDATE tuning_oversight_findings
         SET status='acknowledged', lead_response=$2, responded_by=$3, responded_at=now(), updated_at=now()
         WHERE id=$1 RETURNING *`,
        [finding.id, response, actor.id],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, finding.target_scope === 'workflow' ? null : finding.target_scope, 'oversight_finding_responded',
        `已回应监管发现「${finding.title}」(${actor.id})：${response.slice(0, 120)}`,
        { finding_id: finding.id, severity: finding.severity, status: f2.status });
      if (finding.overseer_member_id && finding.overseer_member_id !== actor.id) {
        await notify(cx, workflow.task_id, finding.overseer_member_id, 'tuning_oversight_response', `tuning:ov_resp:${finding.id}:${Date.now()}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          finding_id: finding.id,
          by_member_id: actor.id,
          message: `@${actor.id} 已整改并回应您在 TASK-${workflow.task_number} 提交的监管发现「${finding.title}」，监管 Agent 正在自动复核（亦可人工介入闭环）`,
          url: `/tuning/${workflowId}?tab=oversight`,
        });
      }
      const autoReverify = rawInput.skip_auto_reverify === true || workflow.status !== 'running'
        ? []
        : await maybeTriggerAutoOversightTx(cx, workflow, actor.id, {
            onlyOverseerId: finding.overseer_id,
            focus: 'verification_recheck',
            triggerKind: 'verification_recheck',
            triggerKey: `reverify:${finding.id}:${Date.now()}`,
            branchKey: finding.target_scope === 'workflow' ? null : finding.target_scope,
            reverifyFinding: f2,
            bypassCooldown: true,
          });
      return { workflow, finding: f2, ...(autoReverify.length ? { __postA2APushes: autoReverify } : {}) };
    }

    if (action === 'arbitrate_oversight_finding') {
      assertWorkflowExecutable(workflow, null, '主控裁决独立监管发现');
      ensure(
        actor.id === workflow.created_by || actor.role === 'admin' || actor.role === 'owner',
        'LEAD_ONLY_ARBITRATE',
        '仅工作流主控负责人或管理员可执行主控裁决与转发子任务（防止绕过主控产生决策互踩）',
        403,
      );
      const fId = String(rawInput.finding_id || '').trim();
      const finding = await one(`SELECT * FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [fId, workflowId], cx);
      ensure(finding, 'NOT_FOUND', '未找到指定的监管发现', 404);
      ensure(['open', 'acknowledged'].includes(finding.status), 'INVALID_STATE', `监管发现当前已处于 ${finding.status} 状态`, 409);
      const decision = z.enum(['forward_to_branch', 'lead_respond']).default('forward_to_branch').parse(rawInput.decision || 'forward_to_branch');
      if (decision === 'forward_to_branch') {
        const targetBranchKey = String(rawInput.target_branch || rawInput.branch_key || (finding.target_scope !== 'workflow' ? finding.target_scope : '')).trim();
        const instruction = String(rawInput.instruction || rawInput.note || '').trim();
        const leadReason = String(rawInput.reason || '').trim();
        const fwd = await forwardArbitratedFindingToBranchTx(cx, workflow, actor.id, finding, targetBranchKey, instruction, leadReason, { autonomous: false });
        return {
          workflow,
          finding: fwd.finding,
          branch: fwd.targetBranch,
          dispatch: fwd.dispatch,
          ...(fwd.pushItem ? { __postA2APush: fwd.pushItem } : {}),
        };
      }
      const response = String(rawInput.response || rawInput.lead_response || '').trim().slice(0, 1200);
      ensure(response.length >= 4, 'RESPONSE_REQUIRED', '主控直接回应时请填写至少 4 字的裁决说明与证据', 400);
      const fullLeadResp = `[主控 lead 裁决直接回应] ${response}`.slice(0, 1200);
      const f2 = await one(
        `UPDATE tuning_oversight_findings
         SET status='acknowledged', lead_response=$2, responded_by=$3, responded_at=now(), updated_at=now()
         WHERE id=$1 RETURNING *`,
        [finding.id, fullLeadResp, actor.id],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, 'lead', 'oversight_finding_responded',
        `主控 lead (@${actor.id}) 已直接裁决并回应监管发现「${finding.title}」：${response.slice(0, 120)}`,
        { finding_id: finding.id, severity: finding.severity, status: f2.status, decision: 'lead_respond' });
      const autoReverify = rawInput.skip_auto_reverify === true || workflow.status !== 'running'
        ? []
        : await maybeTriggerAutoOversightTx(cx, workflow, actor.id, {
            onlyOverseerId: finding.overseer_id,
            focus: 'verification_recheck',
            triggerKind: 'verification_recheck',
            triggerKey: `reverify_lead:${finding.id}:${Date.now()}`,
            branchKey: 'lead',
            reverifyFinding: f2,
            bypassCooldown: true,
          });
      return { workflow, finding: f2, ...(autoReverify.length ? { __postA2APushes: autoReverify } : {}) };
    }

    if (action === 'resolve_oversight_finding') {
      const fId = String(rawInput.finding_id || '').trim();
      const finding = await one(`SELECT * FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [fId, workflowId], cx);
      ensure(finding, 'NOT_FOUND', '未找到指定的监管发现', 404);
      ensure(['open', 'acknowledged'].includes(finding.status), 'INVALID_STATE', `监管发现已处于终态 ${finding.status}`, 409);
      ensure(
        String(finding.overseer_member_id) === String(actor.id),
        'OVERSEER_ONLY_CLOSE',
        `独立监管发现「${finding.title}」只能由监管同事 @${finding.overseer_member_id} 本人复核后关闭或撤回（主控/执行方不可自行关闭）`,
        403,
      );
      const nextStatus = rawInput.decision === 'dismissed' ? 'dismissed' : 'resolved';
      const note = String(rawInput.resolution_note || rawInput.note || '监管同事已复核整改结果并确认闭环').trim().slice(0, 800);
      const f2 = await one(
        `UPDATE tuning_oversight_findings
         SET status=$2, resolution_note=$3, resolved_by=$4, resolved_mode='human_override', resolved_at=now(), updated_at=now()
         WHERE id=$1 RETURNING *`,
        [finding.id, nextStatus, note, actor.id],
        cx,
      );
      // Supersede any pending verification_recheck dispatches targeting this already-closed finding so 0 tokens are wasted!
      await cx.query(
        `UPDATE tuning_dispatches
         SET status='superseded', result_json=COALESCE(result_json,'{}'::jsonb)||$3::jsonb, updated_at=now()
         WHERE workflow_id=$1 AND status='pending' AND payload_json->'extra'->>'reverify_finding_id'=$2`,
        [workflowId, finding.id, JSON.stringify({ superseded_reason: 'finding_already_resolved', resolved_by: actor.id })],
      );
      await emitTuningEvent(cx, workflow, actor.id, finding.target_scope === 'workflow' ? null : finding.target_scope, 'oversight_finding_resolved',
        `监管同事 @${actor.id} 已${nextStatus === 'dismissed' ? '撤回' : '复核关闭'}监管发现「${finding.title}」（人工复核）：${note.slice(0, 120)}`,
        { finding_id: finding.id, severity: finding.severity, decision: nextStatus, resolved_mode: 'human_override' });
      if (workflow.created_by && workflow.created_by !== actor.id) {
        await notify(cx, workflow.task_id, workflow.created_by, 'tuning_oversight_resolved', `tuning:ov_res:${finding.id}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          finding_id: finding.id,
          by_member_id: actor.id,
          message: `监管同事 @${actor.id} 已复核关闭 TASK-${workflow.task_number} 的监管发现「${finding.title}」`,
          url: `/tuning/${workflowId}?tab=oversight`,
        });
      }
      await reconcileCloseoutBlockedReviewTx(cx, workflowId, finding.overseer_id, finding.objective_version);
      return { workflow, finding: f2 };
    }

    // H-3: Explicit colleague-only manual override for a failed / verdict_missing / scope_violation closeout oversight review
    if (action === 'override_closeout_oversight') {
      ensure(workflow.status !== 'completed', 'WORKFLOW_COMPLETED', '工作流已结项，无法覆写收尾监管状态', 409);
      const ovId = String(rawInput.overseer_id || '').trim();
      const ov = await one(`SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [ovId, workflowId], cx);
      ensure(ov, 'NOT_FOUND', '未找到指定的监管 Agent', 404);
      ensure(ov.status === 'active', 'OVERSEER_NOT_ACTIVE', '监管 Agent 未激活', 409);
      ensure(
        String(ov.overseer_member_id) === String(actor.id),
        'OVERSEER_ONLY_OVERRIDE',
        `仅监管同事 @${ov.overseer_member_id} 本人可对其异常/缺失判定的交付收尾审查执行人工复核放行（主控不可自行放行）`,
        403,
      );
      ensure(rawInput.expected_objective_version != null, 'EXPECTED_VERSION_REQUIRED', '人工复核放行必须携带 expected_objective_version', 400);
      ensure(rawInput.expected_closeout_revision != null, 'EXPECTED_CLOSEOUT_REVISION_REQUIRED', '人工复核放行必须携带 expected_closeout_revision', 400);
      const expV = z.number().int().positive().parse(Number(rawInput.expected_objective_version));
      const expRev = z.number().int().positive().parse(Number(rawInput.expected_closeout_revision));
      ensure(expV === Number(workflow.objective_version), 'OBJECTIVE_VERSION_CONFLICT', `当前目标版本已变更为 v${workflow.objective_version}`, 409);
      const co = workflow.closeout_json && typeof workflow.closeout_json === 'object' ? workflow.closeout_json : null;
      ensure(co && co.status === 'completed' && Number(co.revision || 0) === expRev, 'CLOSEOUT_REVISION_CONFLICT', `交付收尾修订版已变更（当前 rev ${co?.revision || 0}）`, 409);
      const reason = String(rawInput.reason || rawInput.note || '').trim().slice(0, 600);
      ensure(co.oversight_review?.reviews?.[ovId], 'NO_CLOSEOUT_OVERSIGHT_RECORD', '当前修订未分配给该监管人', 409);
      ensure(reason.length >= 6 && reason !== 'overseer_switched_to_manual_mode'
        && reason !== `监管同事 @${ov.overseer_member_id} 已人工核查复现包与稳态数据，确认放行当前收尾`,
      'REASON_REQUIRED', '请填写至少 6 字的实际复核依据', 400);
      const openOwnBlk = await one(
        `SELECT count(*)::int AS cnt FROM tuning_oversight_findings
         WHERE workflow_id=$1 AND overseer_id=$2 AND objective_version=$3 AND severity='blocker' AND status IN ('open','acknowledged')`,
        [workflowId, ov.id, workflow.objective_version],
        cx,
      );
      ensure(Number(openOwnBlk?.cnt || 0) === 0, 'OVERSIGHT_BLOCKER_OPEN', `该监管下尚有 ${openOwnBlk.cnt} 项未关闭阻断发现，请先复核关闭阻断后再放行收尾`, 409);
      const ovRevUpdated = await updateCloseoutOversightReviewTx(cx, workflowId, ov.id, (prev) => ({
        ...(prev || {}),
        overseer_id: ov.id,
        overseer_member_id: ov.overseer_member_id,
        previous_status: prev?.status || 'unknown',
        status: 'manual_override',
        override_by: actor.id,
        override_reason: reason,
        override_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }), { expectedObjectiveVersion: expV, expectedCloseoutRevision: expRev });
      ensure(ovRevUpdated, 'NO_CLOSEOUT_OVERSIGHT_RECORD', '当前收尾修订版未登记该监管同事的收尾审查记录', 409);
      // Supersede any pending closeout_completed dispatch for this overseer so it doesn't waste tokens
      const ovBranchKey = `oversight:${ov.id.slice(0, 12)}`;
      await cx.query(
        `UPDATE tuning_dispatches SET status='superseded', updated_at=now()
         WHERE workflow_id=$1 AND branch_key=$2 AND status='pending' AND (payload_json->'extra'->>'trigger_kind')='closeout_completed'`,
        [workflowId, ovBranchKey],
      );
      await emitTuningEvent(cx, workflow, actor.id, null, 'closeout_oversight_overridden',
        `监管同事 @${actor.id} 已对目标 v${expV} 收尾 rev ${expRev} 的异常/缺失监管审查执行显式人工复核放行：${reason.slice(0, 140)}`,
        { overseer_id: ov.id, objective_version: expV, closeout_revision: expRev, reason });
      const nextWf = await one(`SELECT * FROM tuning_workflows WHERE id=$1`, [workflowId], cx);
      return { workflow: nextWf, oversight_review: ovRevUpdated };
    }

    // ==================== BACKUP DELEGATE POOL (ROUND-ROBIN PARALLELISM) ====================
    if (action === 'accept_backup_delegate') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      const backups = Array.isArray(b.backup_delegates_json) ? [...b.backup_delegates_json] : [];
      const idx = backups.findIndex(x => String(x?.member_id) === actor.id && x?.status === 'pending_acceptance');
      ensure(idx >= 0, 'NOT_INVITED', '当前没有待您接收的备选并行委派邀请', 403);
      // Duty separation: cannot be active workflow/branch overseer and backup delegate for the same branch
      const conflictOv = await one(
        `SELECT id, scope FROM tuning_overseers
         WHERE workflow_id=$1 AND overseer_member_id=$2 AND status IN ('pending_acceptance','active')
           AND (scope='workflow' OR scope=$3) LIMIT 1`,
        [workflowId, actor.id, b.branch_key],
        cx,
      );
      ensure(!conflictOv, 'DUTY_SEPARATION_CONFLICT', `您已是本工作流/分支的独立监管方，为保障职责分离不可兼任备选执行委派人`, 403);
      const chosenAgent = await resolveMemberAgentForGrant(actor.id, rawInput.agent_id);
      const nextHarness = ['dsh', 'codex', 'agy'].includes(String(rawInput.harness || '')) ? String(rawInput.harness) : (b.harness || 'dsh');
      const bkSkills = Array.isArray(b.skills_json) && b.skills_json.length ? b.skills_json.map(String) : [b.skill_ref || 'agent-led-inference-tuner'];
      const bkWs = resolveAmTaskWorkspace({
        baseProjectPath: rawInput.project_path ? normalizeSafeProjectPath(rawInput.project_path, b.project_path) : b.project_path,
        role: b.role,
        track: b.track,
        skills: bkSkills,
        taskNumber: workflow.task_number,
        workflowTitle: workflow.title,
      });
      const grantId = randomUUID();
      await cx.query(
        `UPDATE tuning_codexweb_grants SET status='revoked', revoked_at=now(), revoked_by=$4
         WHERE workflow_id=$1 AND scope_kind='backup_pool' AND scope_ref=$2 AND grantor_member_id=$3 AND status='active'`,
        [workflowId, b.branch_key, actor.id, actor.id],
      );
      const grantRow = await one(
        `INSERT INTO tuning_codexweb_grants(id, workflow_id, scope_kind, scope_ref, grantor_member_id, agent_id, agent_name, agent_kind, auth_mode, status, meta_json)
         VALUES($1,$2,'backup_pool',$3,$4,$5,$6,$7,$8,'active',$9) RETURNING *`,
        [
          grantId, workflowId, b.branch_key, actor.id,
          chosenAgent.id, chosenAgent.name, chosenAgent.kind, chosenAgent.auth_mode,
          JSON.stringify({ harness: nextHarness, project_path: bkWs.project_path, backup_pool: true }),
        ],
        cx,
      );
      const prevEntry = backups[idx];
      backups[idx] = {
        ...prevEntry,
        status: 'accepted',
        agent_id: chosenAgent.id,
        agent_name: chosenAgent.name,
        agent_kind: chosenAgent.kind,
        harness: nextHarness,
        project_path: bkWs.project_path,
        codexweb_grant_id: grantId,
        accepted_at: new Date().toISOString(),
      };
      const b2 = await one(
        `UPDATE tuning_branches SET backup_delegates_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [b.id, JSON.stringify(backups)],
        cx,
      );
      if (prevEntry.delegation_id) {
        await cx.query(`UPDATE notifications SET read_at=COALESCE(read_at, now()) WHERE dedupe=$1`, [`tuning:bkdel:${workflowId}:${b.branch_key}:${prevEntry.delegation_id}`]);
      }
      await emitTuningEvent(cx, workflow, actor.id, b.branch_key, 'backup_delegate_accepted',
        `同事 @${actor.id} 已加入子任务 ${b.branch_key} 的备选并行执行池（授权「${chosenAgent.name}」· ${nextHarness.toUpperCase()}）`,
        { grant_id: grantId, agent_id: chosenAgent.id, agent_name: chosenAgent.name, harness: nextHarness, project_path: bkWs.project_path });
      if (workflow.created_by && workflow.created_by !== actor.id) {
        await notify(cx, workflow.task_id, workflow.created_by, 'tuning_backup_delegate_accepted', `tuning:bkacc:${grantId}`, {
          workflow_id: workflowId,
          task_number: workflow.task_number,
          branch_key: b.branch_key,
          by_member_id: actor.id,
          message: `同事 @${actor.id} 已加入 TASK-${workflow.task_number} 子任务「${b.branch_key}」备选并行执行池（${chosenAgent.name} · ${nextHarness.toUpperCase()}），主控分裂并行子任务时将自动均分负载`,
          url: `/tuning/${workflowId}?focus=${encodeURIComponent(b.branch_key)}`,
        });
      }
      // Inform lead coordinator smoothly that pool capacity increased (does not interrupt in-flight experiments)
      if (workflow.status === 'running') {
        const leadBr = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key='lead' FOR UPDATE`, [workflowId], cx);
        if (leadBr && ['idle', 'running'].includes(leadBr.status)) {
          const acceptedCount = backups.filter(x => x.status === 'accepted').length;
          const noteTxt = `[AM·TASK-${workflow.task_number} · 备选并行执行池扩容通知]\n同事 @${actor.id} 已接受加入「${b.branch_key}」备选并行池（实例「${chosenAgent.name}」· Harness=${nextHarness.toUpperCase()}）。当前「${b.branch_key}」可用并行池已含 主负责人 + ${acceptedCount} 名备选同事，若需并行推进可调用 \`tuning_split_branch(workflow_id="${workflowId}", parent_branch_key="${b.branch_key}", shards=[...])\` 均分派发（上限 ${b.max_splits || 2} 个分裂子任务）。`;
          await enqueueDispatch(cx, workflow, workflow.task_number, leadBr, 'dsh_turn', {
            dsh_prompt: noteTxt,
            prompt: noteTxt,
            run_label: `备选池就位：@${actor.id} 加入 ${b.branch_key}`,
            dedupe_suffix: 'bk-ready-' + grantId.slice(0, 8),
          });
        }
      }
      return {
        workflow,
        branch: b2,
        grant: grantRow,
        __postGrantVerify: grantRow,
        __postSyncBootstrap: {
          kind: 'backup_pool',
          workflow,
          grant: grantRow,
          branch: b2,
          projectPath: bkWs.project_path,
          taskSubdir: bkWs.task_subdir || '',
          requiredSkills: bkSkills,
          overwriteOutdated: rawInput.overwrite_outdated_skills !== false,
        },
      };
    }

    if (action === 'decline_backup_delegate' || action === 'revoke_backup_delegate') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      const targetMemberId = action === 'decline_backup_delegate'
        ? actor.id
        : String(rawInput.member_id || actor.id).trim();
      const backups = Array.isArray(b.backup_delegates_json) ? [...b.backup_delegates_json] : [];
      const idx = backups.findIndex(x => String(x?.member_id) === targetMemberId);
      ensure(idx >= 0, 'NOT_FOUND', `未找到备选委派人 @${targetMemberId}`, 404);
      const entry = backups[idx];
      if (action === 'decline_backup_delegate') {
        ensure(entry.status === 'pending_acceptance', 'INVALID_STATE', '该备选邀请已处理', 409);
        backups[idx] = { ...entry, status: 'declined', declined_at: new Date().toISOString() };
      } else {
        if (entry.codexweb_grant_id) {
          await cx.query(
            `UPDATE tuning_codexweb_grants SET status='revoked', revoked_at=now(), revoked_by=$2 WHERE id=$1`,
            [entry.codexweb_grant_id, actor.id],
          );
        }
        backups.splice(idx, 1);
      }
      const b2 = await one(
        `UPDATE tuning_branches SET backup_delegates_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [b.id, JSON.stringify(backups)],
        cx,
      );
      await emitTuningEvent(cx, workflow, actor.id, b.branch_key,
        action === 'decline_backup_delegate' ? 'backup_delegate_declined' : 'backup_delegate_revoked',
        action === 'decline_backup_delegate'
          ? `同事 @${targetMemberId} 已谢绝加入 ${b.branch_key} 备选并行执行池`
          : `已将 @${targetMemberId} 移出 ${b.branch_key} 备选并行执行池并撤销备选授权`,
        { member_id: targetMemberId });
      return { workflow, branch: b2 };
    }

    // ==================== AUTONOMOUS PARALLEL SPLIT (ANTI-OVERLAP + ROUND-ROBIN) ====================
    if (action === 'split_branch') {
      ensure(workflow.status === 'running', 'WORKFLOW_NOT_RUNNING', `当前工作流处于 ${workflow.status}，无法分裂并行子任务`, 409);
      const parentKey = String(rawInput.parent_branch_key || rawInput.branch_key || '').trim();
      const parent = await getBranch(parentKey);
      ensure(parent.role !== 'master' && parent.track !== 'lead', 'CANNOT_SPLIT_MASTER', '主控节点不可被分裂，请对具体子任务分支调用分裂', 400);
      ensure(!parent.parent_branch_key, 'CANNOT_NEST_SPLIT', `分支 ${parent.branch_key} 本身已是分裂子任务（父节点 ${parent.parent_branch_key}），禁止多级嵌套分裂以防任务爆炸`, 400);
      ensure(Boolean(parent.allow_split), 'SPLIT_DISABLED', `子任务 ${parent.branch_key} 未开启「允许主控动态分裂」，如需分裂请先在节点配置中开启`, 403);
      // AR09: NEVER split a paused, guardrail-paused, quarantined, terminal, queued, never-started, or unready track_formal parent!
      ensure(
        !['paused', 'paused_guardrail', 'quarantined', 'cancelled', 'completed', 'queued'].includes(parent.status),
        parent.status === 'paused' || parent.status === 'paused_guardrail' ? 'PARENT_PAUSED' : 'PARENT_INACTIVE',
        `父子任务 ${parent.branch_key} 当前状态为 ${parent.status}，禁止绕过暂停/排队状态分裂新分片`,
        409,
      );
      ensure(
        !(parent.track === 'track_formal' && !parent.design_ready) && parent.runtime_context_json?.never_started !== true,
        'PARENT_UNREADY_FOR_SPLIT',
        `父子任务 ${parent.branch_key} 尚未通过 DESIGN_READY 准入或从未启动，禁止直接分裂执行分片（请先完成准入或新建独立探索分支）`,
        409,
      );

      const shardsInput = z.array(splitShardSpecSchema).min(1).max(8).parse(rawInput.shards || []);
      const allBranches = await many(`SELECT * FROM tuning_branches WHERE workflow_id=$1 ORDER BY branch_key`, [workflowId], cx);
      const existingChildren = allBranches.filter(x => x.parent_branch_key === parent.branch_key);
      const activeChildren = existingChildren.filter(x => !['cancelled', 'completed'].includes(x.status));
      const maxSplits = Math.min(8, Math.max(1, Number(parent.max_splits || 2)));
      ensure(
        activeChildren.length + shardsInput.length <= maxSplits,
        'SPLIT_LIMIT_EXCEEDED',
        `子任务 ${parent.branch_key} 最多允许 ${maxSplits} 个活跃并行分裂任务（已有 ${activeChildren.length} 个活跃，本次请求 ${shardsInput.length} 个），请先终止已完成/冗余分支或调高分裂上限`,
        409,
        { max_splits: maxSplits, active_children: activeChildren.length, requested: shardsInput.length },
      );
      const totalActiveBranches = allBranches.filter(x => !['cancelled', 'completed'].includes(x.status)).length;
      ensure(totalActiveBranches + shardsInput.length <= 16, 'WORKFLOW_BRANCH_LIMIT', '单个工作流同时活跃分支总数上限为 16，防止并发爆炸与 Token 失控', 409);

      // Anti-overlap & anti-duplicate-work guard: check Jaccard similarity of scope_contract against all active workers + within this batch
      const activeScopes = allBranches
        .filter(x => x.role !== 'master' && !['cancelled', 'completed'].includes(x.status) && x.scope_contract)
        .map(x => ({ key: x.branch_key, scope: x.scope_contract }));
      for (let i = 0; i < shardsInput.length; i++) {
        const sc = shardsInput[i].scope_contract;
        for (const ex of activeScopes) {
          const sim = computeScopeOverlap(sc, ex.scope);
          ensure(
            sim < 0.65,
            'OVERLAPPING_SHARD_SCOPE',
            `分裂子任务「${shardsInput[i].title}」的独占范围与现有活跃分支 ${ex.key} 高度重叠（相似度 ${(sim * 100).toFixed(0)}%），已拦截以防重复干活浪费 Token；请明确正交分工边界`,
            409,
          );
        }
        for (let j = 0; j < i; j++) {
          const sim = computeScopeOverlap(sc, shardsInput[j].scope_contract);
          ensure(
            sim < 0.65,
            'OVERLAPPING_SHARD_SCOPE',
            `本批分裂中「${shardsInput[i].title}」与「${shardsInput[j].title}」的独占范围高度重叠（相似度 ${(sim * 100).toFixed(0)}%），请拆分为真正正交的子任务`,
            409,
          );
        }
      }

      // Build Active Round-Robin Assignee Pool: [Primary Owner (self or accepted primary colleague), ...All Accepted Backup Delegates]
      const activePool = [];
      if (parent.delegation_status === 'accepted' && parent.assignee_member_id && parent.codexweb_grant_id) {
        const pGrant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [parent.codexweb_grant_id], cx);
        if (pGrant) {
          activePool.push({
            member_id: parent.assignee_member_id,
            is_owner: false,
            agent_id: pGrant.agent_id,
            agent_name: pGrant.agent_name,
            agent_kind: pGrant.agent_kind,
            auth_mode: pGrant.auth_mode,
            auth_verified: Boolean(pGrant.auth_verified),
            harness: parent.harness || 'dsh',
            project_path: parent.project_path,
            source_grant: pGrant,
          });
        }
      }
      if (!activePool.length) {
        // Inherit parent branch's explicit CodexWeb instance -> else lead branch's instance -> else workflow default!
        const leadBrForSplit = allBranches.find(x => x.role === 'master' || x.track === 'lead' || x.branch_key === 'lead');
        const effParentAgId = parent.target_agent_id || leadBrForSplit?.target_agent_id || workflow.target_agent_id;
        const effParentAgName = parent.target_agent_id
          ? (parent.target_agent_name || workflow.target_agent_name)
          : (leadBrForSplit?.target_agent_id ? (leadBrForSplit.target_agent_name || workflow.target_agent_name) : workflow.target_agent_name);
        const effParentAgKind = parent.target_agent_id
          ? (parent.target_agent_kind || 'external')
          : (leadBrForSplit?.target_agent_id ? (leadBrForSplit.target_agent_kind || 'external') : (workflow.target_agent_kind || 'managed'));
        const effParentAgOwnerId = parent.target_agent_id
          ? (parent.target_agent_owner_id || workflow.created_by)
          : (leadBrForSplit?.target_agent_id ? (leadBrForSplit.target_agent_owner_id || workflow.created_by) : workflow.created_by);
        activePool.push({
          member_id: workflow.created_by,
          is_owner: true,
          agent_id: effParentAgId,
          agent_name: effParentAgName,
          agent_kind: effParentAgKind,
          agent_owner_id: effParentAgOwnerId,
          auth_mode: 'owner_default',
          auth_verified: true,
          harness: parent.harness || 'dsh',
          project_path: parent.project_path,
          source_grant: null,
        });
      }
      const backups = Array.isArray(parent.backup_delegates_json) ? parent.backup_delegates_json : [];
      for (const bk of backups) {
        if (bk?.status !== 'accepted' || !bk.member_id || !bk.codexweb_grant_id) continue;
        if (activePool.some(p => p.member_id === bk.member_id)) continue;
        const bkGrant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [bk.codexweb_grant_id], cx);
        if (!bkGrant) continue;
        activePool.push({
          member_id: bk.member_id,
          is_owner: false,
          agent_id: bkGrant.agent_id,
          agent_name: bkGrant.agent_name,
          agent_kind: bkGrant.agent_kind,
          auth_mode: bkGrant.auth_mode,
          auth_verified: Boolean(bkGrant.auth_verified),
          harness: bk.harness || parent.harness || 'dsh',
          project_path: bk.project_path || parent.project_path,
          source_grant: bkGrant,
        });
      }

      // Compute current active load per pool member (only active children + parent if parent itself is currently running)
      const loadMap = new Map(activePool.map(p => [p.member_id, 0]));
      for (const ch of activeChildren) {
        const holder = ch.assignee_member_id || workflow.created_by;
        if (loadMap.has(holder)) loadMap.set(holder, (loadMap.get(holder) || 0) + 1);
      }
      if (parent.status === 'running') {
        const pHolder = parent.assignee_member_id || workflow.created_by;
        if (loadMap.has(pHolder)) loadMap.set(pHolder, (loadMap.get(pHolder) || 0) + 1);
      }

      const existingKeySet = new Set(allBranches.map(x => x.branch_key));
      const basePrefix = parent.branch_key.slice(0, 26);
      let seq = existingChildren.length + 1;
      const createdShards = [];
      const createdDispatches = [];
      const parentSkills = Array.isArray(parent.skills_json) && parent.skills_json.length
        ? parent.skills_json.map(String)
        : [parent.skill_ref || 'agent-led-inference-tuner'];

      for (const sh of shardsInput) {
        let shardKey = `${basePrefix}-s${seq}`;
        while (existingKeySet.has(shardKey)) {
          seq += 1;
          shardKey = `${basePrefix}-s${seq}`;
        }
        existingKeySet.add(shardKey);
        seq += 1;

        // Pick assignee: explicit override (if in activePool) OR least-loaded round-robin member!
        let picked = sh.assignee_member_id
          ? activePool.find(p => p.member_id === sh.assignee_member_id)
          : null;
        if (!picked) {
          picked = [...activePool].sort((a, b) => (loadMap.get(a.member_id) || 0) - (loadMap.get(b.member_id) || 0))[0];
        }
        loadMap.set(picked.member_id, (loadMap.get(picked.member_id) || 0) + 1);

        const shardHarness = sh.harness || picked.harness || parent.harness || 'dsh';
        const shardWs = resolveAmTaskWorkspace({
          baseProjectPath: picked.project_path || parent.project_path,
          role: parent.role,
          track: parent.track,
          skills: parentSkills,
          taskNumber: workflow.task_number,
          workflowTitle: workflow.title,
        });
        const isolatedSessionPath = `${shardWs.session_project_path}/${shardKey}`;
        const isolatedSubdir = shardWs.task_subdir ? `${shardWs.task_subdir}/${shardKey}` : shardKey;

        let branchGrantId = null;
        if (!picked.is_owner && picked.source_grant) {
          branchGrantId = randomUUID();
          await cx.query(
            `INSERT INTO tuning_codexweb_grants(id, workflow_id, scope_kind, scope_ref, grantor_member_id, agent_id, agent_name, agent_kind, auth_mode, status, auth_verified, meta_json)
             VALUES($1,$2,'branch',$3,$4,$5,$6,$7,$8,'active',$9,$10)`,
            [
              branchGrantId, workflowId, shardKey, picked.member_id,
              picked.agent_id, picked.agent_name, picked.agent_kind, picked.auth_mode,
              picked.auth_verified,
              JSON.stringify({ inherited_from_grant: picked.source_grant.id, parent_branch_key: parent.branch_key, harness: shardHarness, project_path: shardWs.project_path }),
            ],
          );
        }

        const shardSteps = buildSkillStepFlow({ role: parent.role, track: parent.track, skills: parentSkills, design_ready: parent.design_ready, status: 'idle' });
        const shardRt = {
          ...defaultRuntimeContext(workflow.task_number, {
            branch_key: shardKey,
            role: parent.role,
            track: parent.track,
            project_path: shardWs.project_path,
            session_project_path: isolatedSessionPath,
            task_subdir: isolatedSubdir,
          }),
          first_started_epoch: 1,
          dispatch_state: 'preparing',
          parent_branch_key: parent.branch_key,
          preferred_servers: sh.preferred_servers || [],
          git_branch_suggestion: `am/task-${workflow.task_number}/${shardKey}`,
          ...(branchGrantId ? {
            delegated_a2a: {
              assignee_member_id: picked.member_id,
              agent_id: picked.agent_id,
              agent_name: picked.agent_name,
              agent_kind: picked.agent_kind,
              auth_mode: picked.auth_mode,
              grant_id: branchGrantId,
              project_path: shardWs.project_path,
              session_project_path: isolatedSessionPath,
              task_subdir: isolatedSubdir,
              accepted_at: new Date().toISOString(),
            },
          } : {}),
        };
        const initSum = `由主控从 ${parent.branch_key} 动态分裂待启动（负责人：${picked.is_owner ? '主控本人' : `@${picked.member_id}`} · ${picked.agent_name || '默认实例'} · ${shardHarness.toUpperCase()}）｜范围：${sh.scope_contract.slice(0, 80)}`;
        const shardRow = await one(
          `INSERT INTO tuning_branches(
             workflow_id, branch_key, parent_branch_key, title, role, track, harness,
             llm_provider, llm_model, reasoning_effort,
             project_path, skill_ref, skills_json,
             agents_preset_mode, agents_preset_text, design_ready, status, dies_json,
             runtime_context_json, step_flow_json, last_summary,
             assignee_member_id, delegation_status, delegation_json,
             target_agent_id, target_agent_name, target_agent_kind, target_agent_owner_id, codexweb_grant_id,
             allow_split, max_splits, scope_contract, termination_criteria, backup_delegates_json
           )
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'idle','[]'::jsonb,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,false,1,$28,$29,'[]'::jsonb) RETURNING *`,
          [
            workflowId, shardKey, parent.branch_key, sh.title, parent.role, parent.track, shardHarness,
            parent.llm_provider || '', parent.llm_model || '', parent.reasoning_effort || '',
            shardWs.project_path, parentSkills[0] || parent.skill_ref, JSON.stringify(parentSkills),
            parent.agents_preset_mode || 'overlay', parent.agents_preset_text || '',
            parent.design_ready,
            JSON.stringify(shardRt), JSON.stringify(shardSteps), initSum,
            picked.is_owner ? null : picked.member_id,
            picked.is_owner ? 'none' : 'accepted',
            picked.is_owner ? '{}' : JSON.stringify({ mode: 'assign', from_member_id: actor.id, to_member_id: picked.member_id, accepted_at: new Date().toISOString(), auto_round_robin: true, parent_branch_key: parent.branch_key }),
            picked.is_owner && String(picked.agent_id || '') === String(workflow.target_agent_id || '') ? null : (picked.agent_id || null),
            picked.is_owner && String(picked.agent_id || '') === String(workflow.target_agent_id || '') ? null : (picked.agent_name || null),
            picked.is_owner && String(picked.agent_id || '') === String(workflow.target_agent_id || '') ? null : (picked.agent_kind || null),
            picked.is_owner
              ? (String(picked.agent_id || '') === String(workflow.target_agent_id || '') ? null : (picked.agent_owner_id || workflow.created_by))
              : picked.member_id,
            branchGrantId,
            sh.scope_contract,
            sh.termination_criteria,
          ],
          cx,
        );
        createdShards.push(shardRow);

        const shardFullPrompt = [
          `[AM·TASK-${workflow.task_number} · 主控分裂并行子任务 ${shardKey}（父节点：${parent.branch_key}）]`,
          `独占范围（严禁与兄弟分支重复或互踩）：${sh.scope_contract}`,
          `明确终止条件（满足即停并汇报）：${sh.termination_criteria}`,
          ...(sh.preferred_servers?.length ? [`优先推荐算力机（避免与兄弟分支抢卡）：${sh.preferred_servers.join(', ')}`] : []),
          `独立隔离工作目录：${isolatedSessionPath}（远端目录：${shardRt.remote_workdir} · 建议 Git 分支：am/task-${workflow.task_number}/${shardKey}）`,
          `自主排障修复原则：在不违反安全/隔离/不造假红线的前提下，默认规则仅作护栏而非死板流程图；遇任何未知环境、容器、编译、依赖或代码问题，请按「一手取证 → 对照正常样本 Diff → 主动修配置/代码/策略验证 → 同假设失败 2 次必须换本质不同维度」自主修通，切勿机械复读同一失败命令或遇障即停！`,
          `跨容器受限代取规则：遇私有 GitHub 仓、Docker 拉取或 SSH 受限时立即调 \`tuning_ask(workflow_id="${workflowId}", from_branch="${shardKey}", to_branch="lead", kind="resource_fetch", resource_hint="...", question="...")\` 让主控代取，切勿死循环重试！`,
          '',
          `--- 主控下发的本分支具体执行指令 ---`,
          sh.prompt,
        ].join('\n');

        const disp = await enqueueDispatch(cx, workflow, workflow.task_number, shardRow, 'dsh_turn', {
          dsh_prompt: shardFullPrompt,
          prompt: shardFullPrompt,
          run_label: `并行分裂 · ${sh.title}`.slice(0, 140),
          delegated_a2a: Boolean(branchGrantId),
          dedupe_suffix: `split-${shardKey}`,
        });
        createdDispatches.push(disp);
      }

      await emitTuningEvent(cx, workflow, actor.id, parent.branch_key, 'branch_split',
        `主控将 ${parent.branch_key} 动态分裂为 ${createdShards.length} 个正交并行子任务（${createdShards.map(s => `${s.branch_key}→${s.assignee_member_id ? `@${s.assignee_member_id}` : '本人'}`).join(' / ')}）`,
        {
          parent_branch_key: parent.branch_key,
          pool_size: activePool.length,
          shards: createdShards.map(s => ({
            branch_key: s.branch_key,
            title: s.title,
            assignee_member_id: s.assignee_member_id || workflow.created_by,
            harness: s.harness,
            scope_contract: s.scope_contract,
            termination_criteria: s.termination_criteria,
          })),
        });
      await syncTuningCheckpointToTaskTx(cx, workflow, {
        memberId: actor.id,
        branchKey: 'lead',
        stage: `主控并行分裂 · ${parent.branch_key}`,
        kind: 'progress',
        reportedState: 'working',
        summary: [
          `### 🔀 主控动态并行分裂（父任务 \`${parent.branch_key}\`）`,
          '',
          `| 并行子任务 | 负责人 | Harness | 独占范围 | 终止条件 |`,
          `| --- | --- | --- | --- | --- |`,
          ...createdShards.map(s => `| \`${s.branch_key}\` ${String(s.title || '').replace(/\|/g, '/')} | @${s.assignee_member_id || workflow.created_by} | ${String(s.harness || 'dsh').toUpperCase()} | ${String(s.scope_contract || '—').replace(/\|/g, '/').slice(0, 100)} | ${String(s.termination_criteria || '—').replace(/\|/g, '/').slice(0, 80)} |`),
        ].join('\n'),
        decisions: [`动态分裂 ${createdShards.length} 路并行子任务：${createdShards.map(s => s.branch_key).join('、')}`],
        nextActions: ['各分裂子任务独立推进并按 7 段规范定时上报里程碑'],
        source: actor.source === 'web' ? 'web' : 'mcp',
        collaboration: `并行分裂 ${createdShards.length} 路 · 执行池 ${activePool.length} 人`,
      });

      // Trigger lightweight oversight audit on split rationality (overlap / stop criteria / card conflict)
      const splitOvPushes = await maybeTriggerAutoOversightTx(cx, workflow, actor.id, {
        triggerKind: 'branch_split',
        triggerKey: `split_${parent.branch_key}_${createdShards.map(s => s.branch_key).join('_')}`,
        focus: 'plan_critique',
        branchKey: parent.branch_key,
        bypassCooldown: true,
        customNote: `主控刚将 ${parent.branch_key} 动态分裂为 ${createdShards.length} 个并行子任务，请重点审查分工是否正交无重复劳动、终止条件是否可验证、是否避免同机抢卡与互踩。`,
      });
      const ownerSplitShards = createdShards.filter(s => !s.codexweb_grant_id);
      return {
        workflow,
        parent_branch: parent,
        shards: createdShards,
        dispatches: createdDispatches,
        pool_distribution: activePool.map(p => ({ member_id: p.member_id, agent_name: p.agent_name, active_shards: loadMap.get(p.member_id) || 0 })),
        ...(ownerSplitShards.length ? {
          __postOwnerBootstrap: { targetAgentId: workflow.target_agent_id, workflow, branches: ownerSplitShards },
        } : {}),
        ...(createdShards.length && Array.isArray(workflow.candidate_resources_json) && workflow.candidate_resources_json.length ? {
          __postComputeProvisions: createdShards.map(s => ({ workflowId: workflow.id, branchKey: s.branch_key, force: true })),
        } : {}),
        ...(splitOvPushes.length ? { __postA2APushes: splitOvPushes } : {}),
      };
    }

    // ==================== ON-DEMAND COMPUTE POOL CREDENTIAL SYNC ====================
    if (action === 'sync_compute_env') {
      const bKey = rawInput.branch_key ? String(rawInput.branch_key).trim() : null;
      if (bKey) await getBranch(bKey);
      return {
        workflow,
        __postSyncComputeEnv: { workflowId: workflow.id, branchKey: bKey, force: rawInput.force !== false },
      };
    }

    // ==================== CLEAN SHARD / BRANCH TERMINATION & PRUNING ====================
    if (action === 'terminate_branch') {
      const b = await getBranch(String(rawInput.branch_key || ''));
      ensure(b.role !== 'master' && b.track !== 'lead', 'CANNOT_TERMINATE_MASTER', '主控节点不可被终止，如需全局暂停请使用 force_pause', 400);
      // AR04: NEVER silently default omitted outcome to 'converged'! Default to 'unspecified' and verify via unified guard!
      const outcome = ['converged', 'pruned_redundant', 'pruned_no_progress', 'aborted'].includes(String(rawInput.outcome || ''))
        ? String(rawInput.outcome)
        : 'unspecified';
      const reason = String(rawInput.reason || '').trim() || '主控裁决终止该子任务';
      const allowManualForceTrunk = actor.source === 'web' && rawInput.force_terminate_last_trunk === true;
      await assertCanTerminateOrCancelBranchTx(cx, workflow, b, {
        outcome,
        reason,
        actor,
        forceManual: allowManualForceTrunk,
      });
      const nextStatus = outcome === 'converged' ? 'completed' : 'cancelled';
      const outcomeLabels = {
        unspecified: '未裁决终止',
        converged: '达成终止条件收束',
        pruned_redundant: '冗余剪枝（他线已解决）',
        pruned_no_progress: '无收益剪枝省 Token',
        aborted: '主控中止',
      };
      // Stop-confirm safety: mark active leases as 'stopping' (not prematurely released if session/job running!)
      const activeLeases = await many(`SELECT * FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state='active' FOR UPDATE`, [workflowId, b.branch_key], cx);
      const hasLiveSession = Boolean(b.session_id && !String(b.session_id).startsWith('agy_pending_'));
      if (activeLeases.length) {
        if (hasLiveSession && b.status === 'running') {
          await cx.query(`UPDATE tuning_leases SET state='stopping', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND state='active'`, [workflowId, b.branch_key]);
        } else {
          await releaseBranchLeases(cx, workflowId, b.branch_key, 'released');
          await appendResourceHistory(cx, workflowId, {
            action: 'release',
            branch_key: b.branch_key,
            server: b.current_resource_node || activeLeases[0].server_node,
            dies: activeLeases.map(l => l.die_id),
            note: `子任务终止 (${outcomeLabels[outcome]})，释放 ${activeLeases.length} 张共享卡位`,
          });
        }
      }
      const termSummary = `[${outcomeLabels[outcome]}] ${reason}`;
      const nextRt = withFreshSummaryMeta({
        ...(b.runtime_context_json || {}),
        terminated_at: new Date().toISOString(),
        termination_outcome: outcome,
        termination_reason: reason,
        terminated_by: actor.id,
      }, { text: termSummary, source: 'control:terminate_branch', workflow, branch: b });
      const b2 = await one(
        `UPDATE tuning_branches
         SET status=$2, epoch=epoch+1, last_summary=$3, runtime_context_json=$4,
             dies_json=CASE WHEN $5 THEN '[]'::jsonb ELSE dies_json END,
             current_resource_node=CASE WHEN $5 THEN NULL ELSE current_resource_node END,
             updated_at=now()
         WHERE id=$1 RETURNING *`,
        [b.id, nextStatus, termSummary, JSON.stringify(nextRt), !(hasLiveSession && b.status === 'running')],
        cx,
      );
      await cx.query(
        `UPDATE tuning_dispatches SET status='superseded', updated_at=now()
         WHERE workflow_id=$1 AND branch_key=$2 AND status='pending'`,
        [workflowId, b2.branch_key],
      );
      if (hasLiveSession && b.status === 'running') {
        await enqueueDispatch(cx, workflow, workflow.task_number, b2, 'cancel_trial', {
          note: `主控终止子任务 (${outcomeLabels[outcome]}): ${reason}`,
          dedupe_suffix: 'term-' + b2.epoch,
        });
      }
      await autoCloseBranchNonBlockerFindingsTx(cx, workflow, b2.branch_key, actor.id, `分支 ${b2.branch_key} 已${outcomeLabels[outcome]}（${reason.slice(0, 200)}），遗留非阻断监管提醒自动归档`);
      await emitTuningEvent(cx, workflow, actor.id, b2.branch_key, 'branch_terminated',
        `主控终止子任务 ${b2.branch_key}（${outcomeLabels[outcome]}）：${reason.slice(0, 140)}`,
        { outcome, reason, next_status: nextStatus, had_live_session: hasLiveSession });
      await syncTuningCheckpointToTaskTx(cx, workflow, {
        memberId: actor.id,
        branchKey: 'lead',
        stage: `主控剪枝收束 · ${b2.branch_key}`,
        kind: 'progress',
        reportedState: 'working',
        summary: `### ✂️ 子任务收束/剪枝：\`${b2.branch_key}\`（${b2.title}）\n\n- **结果分类**：${outcomeLabels[outcome]}（状态 → \`${nextStatus}\`）\n- **裁决说明**：${reason}`,
        decisions: [`终止子任务 ${b2.branch_key}：${outcomeLabels[outcome]}`],
        source: actor.source === 'web' ? 'web' : 'mcp',
      });
      const termGrantRow = b.codexweb_grant_id
        ? await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1`, [b.codexweb_grant_id], cx)
        : null;
      const termSp = b.runtime_context_json?.session_project_path || b.project_path;
      return {
        workflow,
        branch: b2,
        outcome,
        ...(termSp && b.parent_branch_key ? {
          __postComputeRevokes: [{ grant: termGrantRow, sessionProjectPath: termSp, ownerId: b.target_agent_owner_id || workflow.created_by, agentId: b.target_agent_id || workflow.target_agent_id }],
        } : {}),
      };
    }

    ensure(false, 'UNKNOWN_ACTION', `不支持的调优控制指令: ${action}`, 400);
  });
  // L05: After durable quarantine commit, throw the 409 rejection cleanly outside transaction!
  if (txResult && txResult.__commitError) {
    ensure(false, txResult.__commitError.code, txResult.__commitError.message, txResult.__commitError.status, txResult.__commitError.details);
  }
  // Post-commit server-side credential verification, automatic Project/Skill bootstrap & A2A push!
  if (txResult && txResult.__postGrantVerify) {
    const grantToCheck = txResult.__postGrantVerify;
    delete txResult.__postGrantVerify;
    const verified = await verifyAuthorizedCodexWebAuth(grantToCheck).catch(() => ({ ok: false }));
    if (verified.ok) {
      await db.query(`UPDATE tuning_codexweb_grants SET auth_verified=true WHERE id=$1 AND status='active'`, [grantToCheck.id]).catch(() => {});
      if (txResult.grant) txResult.grant.auth_verified = true;
    }
    txResult.auth_verification = { ok: Boolean(verified.ok), auth_mode: verified.auth_mode || grantToCheck.auth_mode };
  }
  if (txResult && txResult.__postBranchBootstrap) {
    const bb = txResult.__postBranchBootstrap;
    delete txResult.__postBranchBootstrap;
    const tplMatch = await one(`SELECT agents_md_text FROM tuning_task_templates WHERE project_path=$1`, [bb.projectPath]).catch(() => null);
    const bootstrapReport = bb.autoSyncSkills
      ? await bootstrapCodexWebProjectAndSkills(bb.grant, {
          projectPath: bb.projectPath,
          projectName: bb.projectName,
          taskSubdir: bb.taskSubdir || '',
          requiredSkills: bb.requiredSkills,
          overwriteOutdated: bb.overwriteOutdated,
          agentsMdText: tplMatch?.agents_md_text || '',
        }).catch(err => ({ ok: false, mode: 'agent_fallback', fallback_needed: true, error: err instanceof Error ? err.message : String(err) }))
      : { ok: true, mode: 'skipped', project_path: bb.projectPath, project_action: 'skipped', task_subdir: bb.taskSubdir || null, task_subdir_path: bb.taskSubdir ? `${bb.projectPath}/${bb.taskSubdir}` : null, skills_installed: [], skills_overwritten: [], skills_up_to_date: [], skills_failed: [], fallback_needed: false, agent_bootstrap_prompt: '' };
    txResult.bootstrap = bootstrapReport;
    const postRes = await transaction(async cx => {
      const bCur = await one(`SELECT * FROM tuning_branches WHERE id=$1 FOR UPDATE`, [bb.branch.id], cx);
      if (!bCur) return { dispatch: null, branch: bb.branch };
      const rt = { ...(bCur.runtime_context_json || {}), bootstrap: bootstrapReport };
      const bUpd = await one(
        `UPDATE tuning_branches SET runtime_context_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [bCur.id, JSON.stringify(rt)],
        cx,
      );
      await cx.query(
        `UPDATE tuning_codexweb_grants SET meta_json = COALESCE(meta_json, '{}'::jsonb) || $2::jsonb WHERE id=$1`,
        [bb.grant.id, JSON.stringify({ bootstrap: { ok: bootstrapReport.ok, mode: bootstrapReport.mode, project_action: bootstrapReport.project_action, project_path: bootstrapReport.project_path, installed: (bootstrapReport.skills_installed || []).length, overwritten: (bootstrapReport.skills_overwritten || []).length, checked_at: bootstrapReport.checked_at } })],
      );
      await emitTuningEvent(cx, bb.workflow, actor.id, bUpd.branch_key, 'codexweb_bootstrap_synced',
        `同事 CodexWeb 环境自动自举完成（${bootstrapReport.mode} · Project ${bootstrapReport.project_action || 'reused'}「${bb.projectPath}」· 新装 ${(bootstrapReport.skills_installed || []).length} / 覆盖升级 ${(bootstrapReport.skills_overwritten || []).length} / 已最新 ${(bootstrapReport.skills_up_to_date || []).length}）`,
        {
          grant_id: bb.grant.id,
          project_path: bb.projectPath,
          project_action: bootstrapReport.project_action,
          mode: bootstrapReport.mode,
          skills_installed: bootstrapReport.skills_installed || [],
          skills_overwritten: bootstrapReport.skills_overwritten || [],
          skills_up_to_date: bootstrapReport.skills_up_to_date || [],
          skills_failed: bootstrapReport.skills_failed || [],
          fallback_needed: Boolean(bootstrapReport.fallback_needed),
        });
      let dispatch = null;
      if (bb.canRunNow) {
        const handoffPromptFull = bootstrapReport.fallback_needed && bootstrapReport.agent_bootstrap_prompt
          ? `${bootstrapReport.agent_bootstrap_prompt}\n\n${bb.handoffPack.handoffPrompt}`
          : bb.handoffPack.handoffPrompt;
        dispatch = await enqueueDispatch(cx, bb.workflow, bb.taskNumber, bUpd, 'handoff_resume', {
          note: `同事 @${actor.id} 接手子任务 ${bUpd.branch_key}（Project：${bb.projectPath}），请按主控目标与 A2A 交接胶囊立即承接并汇报进展`,
          handoff_capsule: bb.handoffPack.capsule,
          handoff_prompt: handoffPromptFull,
          bootstrap_fallback: Boolean(bootstrapReport.fallback_needed),
          auto_resume: bb.autoStart,
          delegated_a2a: true,
          dedupe_suffix: `del-${bb.grant.id.slice(0, 8)}`,
        });
      }
      return { dispatch, branch: bUpd };
    });
    txResult.branch = postRes.branch;
    if (postRes.dispatch) txResult.dispatch = postRes.dispatch;
    if (postRes.dispatch) {
      const pushed = await drainA2ADispatchPushes(actor, [{ grant: bb.grant, dispatch: postRes.dispatch }]);
      txResult.a2a_delivery = pushed[0] || { pushed: false, mode: 'outbound_runner' };
    }
  }
  if (txResult && txResult.__postOverseerBootstrap) {
    const ob = txResult.__postOverseerBootstrap;
    delete txResult.__postOverseerBootstrap;
    const bootstrapReport = ob.autoSyncSkills
      ? await bootstrapCodexWebProjectAndSkills(ob.grant, {
          projectPath: ob.projectPath,
          projectName: ob.projectName,
          taskSubdir: ob.taskSubdir || '',
          requiredSkills: ob.requiredSkills,
          overwriteOutdated: ob.overwriteOutdated,
        }).catch(err => ({ ok: false, mode: 'agent_fallback', fallback_needed: true, error: err instanceof Error ? err.message : String(err) }))
      : { ok: true, mode: 'skipped', project_path: ob.projectPath, project_action: 'skipped', task_subdir: ob.taskSubdir || null, task_subdir_path: ob.taskSubdir ? `${ob.projectPath}/${ob.taskSubdir}` : null, skills_installed: [], skills_overwritten: [], skills_up_to_date: [], skills_failed: [], fallback_needed: false, agent_bootstrap_prompt: '' };
    txResult.bootstrap = bootstrapReport;
    const ovPost = await transaction(async cx => {
      const ovCur = await one(`SELECT * FROM tuning_overseers WHERE id=$1 FOR UPDATE`, [ob.overseer.id], cx);
      if (!ovCur) return { overseer: ob.overseer, pushes: [] };
      const st = { ...(ovCur.auto_state_json || {}), bootstrap: bootstrapReport };
      const ovUpd = await one(
        `UPDATE tuning_overseers SET auto_state_json=$2, updated_at=now() WHERE id=$1 RETURNING *`,
        [ovCur.id, JSON.stringify(st)],
        cx,
      );
      await cx.query(
        `UPDATE tuning_codexweb_grants SET meta_json = COALESCE(meta_json, '{}'::jsonb) || $2::jsonb WHERE id=$1`,
        [ob.grant.id, JSON.stringify({ bootstrap: { ok: bootstrapReport.ok, mode: bootstrapReport.mode, project_action: bootstrapReport.project_action, project_path: bootstrapReport.project_path, installed: (bootstrapReport.skills_installed || []).length, overwritten: (bootstrapReport.skills_overwritten || []).length, checked_at: bootstrapReport.checked_at } })],
      );
      await emitTuningEvent(cx, ob.workflow, actor.id, null, 'codexweb_bootstrap_synced',
        `监管同事 CodexWeb 环境自动自举完成（${bootstrapReport.mode} · Project ${bootstrapReport.project_action || 'reused'}「${ob.projectPath}」· 新装 ${(bootstrapReport.skills_installed || []).length} / 覆盖升级 ${(bootstrapReport.skills_overwritten || []).length} / 已最新 ${(bootstrapReport.skills_up_to_date || []).length}）`,
        {
          overseer_id: ovUpd.id,
          grant_id: ob.grant.id,
          project_path: ob.projectPath,
          project_action: bootstrapReport.project_action,
          mode: bootstrapReport.mode,
          skills_installed: bootstrapReport.skills_installed || [],
          skills_overwritten: bootstrapReport.skills_overwritten || [],
          skills_up_to_date: bootstrapReport.skills_up_to_date || [],
          skills_failed: bootstrapReport.skills_failed || [],
          fallback_needed: Boolean(bootstrapReport.fallback_needed),
        });
      const pushes = [];
      if (ob.shouldAutoInit) {
        const wfLive = await one(`SELECT w.*, t.number AS task_number FROM tuning_workflows w JOIN tasks t ON t.id=w.task_id WHERE w.id=$1`, [ob.workflow.id], cx);
        if (wfLive && wfLive.status === 'running') {
          const disp = await enqueueOversightReviewTx(cx, wfLive, ovUpd, ob.grant, {
            actorId: actor.id,
            focus: 'evidence_audit',
            targetScope: ovUpd.scope || 'workflow',
            triggerKind: 'overseer_joined_existing_work',
            triggerKey: `join_v${wfLive.objective_version}_${ovUpd.id.slice(0, 8)}`,
            autoTriggered: true,
            autoApplyVerdict: true,
            autoDispatchChallenge: true,
            bootstrapPrompt: bootstrapReport.fallback_needed ? bootstrapReport.agent_bootstrap_prompt : '',
          });
          if (disp) pushes.push({ grant: ob.grant, dispatch: disp });
        }
      }
      return { overseer: ovUpd, pushes };
    });
    txResult.overseer = ovPost.overseer;
    if (ovPost.pushes.length) {
      txResult.auto_initial_dispatch = ovPost.pushes[0].dispatch;
      await drainA2ADispatchPushes(actor, ovPost.pushes);
    }
  }
  if (txResult && txResult.__postSyncBootstrap) {
    const sb = txResult.__postSyncBootstrap;
    delete txResult.__postSyncBootstrap;
    const bootstrapReport = await bootstrapCodexWebProjectAndSkills(sb.grant, {
      projectPath: sb.projectPath,
      taskSubdir: sb.taskSubdir || '',
      requiredSkills: sb.requiredSkills,
      overwriteOutdated: sb.overwriteOutdated !== false,
    }).catch(err => ({ ok: false, mode: 'agent_fallback', fallback_needed: true, error: err instanceof Error ? err.message : String(err) }));
    txResult.bootstrap = bootstrapReport;
    await transaction(async cx => {
      if (sb.kind === 'oversight') {
        const ovCur = await one(`SELECT * FROM tuning_overseers WHERE id=$1 FOR UPDATE`, [sb.overseer.id], cx);
        if (ovCur) {
          const st = {
            ...(ovCur.auto_state_json || {}),
            session_project_path: bootstrapReport.task_subdir_path || ovCur.auto_state_json?.session_project_path || sb.projectPath,
            task_subdir: bootstrapReport.task_subdir || sb.taskSubdir || null,
            bootstrap: bootstrapReport,
          };
          txResult.overseer = await one(`UPDATE tuning_overseers SET project_path=$2, auto_state_json=$3, updated_at=now() WHERE id=$1 RETURNING *`, [ovCur.id, sb.projectPath, JSON.stringify(st)], cx);
        }
      } else if (sb.kind === 'backup_pool') {
        await cx.query(
          `UPDATE tuning_codexweb_grants SET meta_json = COALESCE(meta_json, '{}'::jsonb) || $2::jsonb WHERE id=$1`,
          [sb.grant.id, JSON.stringify({ bootstrap: { ok: bootstrapReport.ok, mode: bootstrapReport.mode, project_action: bootstrapReport.project_action, project_path: bootstrapReport.project_path, installed: (bootstrapReport.skills_installed || []).length, overwritten: (bootstrapReport.skills_overwritten || []).length } })],
        );
      } else {
        const bCur = await one(`SELECT * FROM tuning_branches WHERE id=$1 FOR UPDATE`, [sb.branch.id], cx);
        if (bCur) {
          const rt = {
            ...(bCur.runtime_context_json || {}),
            session_project_path: bootstrapReport.task_subdir_path || bCur.runtime_context_json?.session_project_path || sb.projectPath,
            task_subdir: bootstrapReport.task_subdir || sb.taskSubdir || null,
            bootstrap: bootstrapReport,
          };
          txResult.branch = await one(`UPDATE tuning_branches SET project_path=$2, runtime_context_json=$3, updated_at=now() WHERE id=$1 RETURNING *`, [bCur.id, sb.projectPath, JSON.stringify(rt)], cx);
        }
      }
      await emitTuningEvent(cx, sb.workflow, actor.id, (sb.kind === 'branch' || sb.kind === 'backup_pool') ? sb.branch.branch_key : null, 'codexweb_bootstrap_synced',
        `已按需同步同事 CodexWeb 环境（${bootstrapReport.mode} · Project ${bootstrapReport.project_action || 'reused'}「${sb.projectPath}」${sb.taskSubdir ? ` / ${sb.taskSubdir}` : ''} · 新装 ${(bootstrapReport.skills_installed || []).length} / 覆盖升级 ${(bootstrapReport.skills_overwritten || []).length}）`,
        { kind: sb.kind, project_path: sb.projectPath, task_subdir: sb.taskSubdir || null, task_subdir_path: bootstrapReport.task_subdir_path || null, mode: bootstrapReport.mode, skills_installed: bootstrapReport.skills_installed || [], skills_overwritten: bootstrapReport.skills_overwritten || [] });
    });
    // Provision authorized candidate compute credentials (`.am-compute/am-ssh.mjs`) immediately into colleague's workspace!
    if (sb.kind === 'branch' && sb.branch?.branch_key && Array.isArray(sb.workflow?.candidate_resources_json) && sb.workflow.candidate_resources_json.length > 0) {
      txResult.compute_env = await syncBranchComputeEnv(actor, sb.workflow.id, sb.branch.branch_key).catch(err => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }
  if (txResult && txResult.__postOwnerBootstrap) {
    const obOwner = txResult.__postOwnerBootstrap;
    delete txResult.__postOwnerBootstrap;
    txResult.owner_bootstrap = await runOwnerAmBootstrap(actor, obOwner.targetAgentId, obOwner.workflow, obOwner.branches).catch(() => []);
  }
  if (txResult && txResult.__postSyncComputeEnv) {
    const sce = txResult.__postSyncComputeEnv;
    delete txResult.__postSyncComputeEnv;
    txResult.compute_env = await syncBranchComputeEnv(actor, sce.workflowId, sce.branchKey, { force: sce.force });
  }
  if (txResult && Array.isArray(txResult.__postComputeProvisions)) {
    const provList = txResult.__postComputeProvisions;
    delete txResult.__postComputeProvisions;
    txResult.compute_env_provisions = [];
    for (const p of provList) {
      const r = await syncBranchComputeEnv(actor, p.workflowId, p.branchKey, { force: Boolean(p.force) }).catch(err => ({
        ok: false,
        branch_key: p.branchKey,
        error: err instanceof Error ? err.message : String(err),
      }));
      txResult.compute_env_provisions.push(r);
    }
  }
  if (txResult && Array.isArray(txResult.__postComputeRevokes)) {
    const revList = txResult.__postComputeRevokes;
    delete txResult.__postComputeRevokes;
    for (const rv of revList) {
      try {
        const tgt = rv.grant
          ? await resolveAuthorizedCodexWebTarget(rv.grant)
          : await resolveCodexWebTarget({ id: rv.ownerId }, rv.agentId || 'managed-default');
        await revokeComputeEnvFromCodexWeb(tgt, rv.sessionProjectPath);
      } catch { /* best-effort credential scrub */ }
    }
  }
  if (txResult && txResult.__postA2APush) {
    const pushItem = txResult.__postA2APush;
    delete txResult.__postA2APush;
    const delivered = await drainA2ADispatchPushes(actor, [pushItem]);
    txResult.a2a_delivery = delivered[0] || { pushed: false, mode: 'outbound_runner' };
  }
  if (txResult && Array.isArray(txResult.__postA2APushes)) {
    const pushItems = txResult.__postA2APushes;
    delete txResult.__postA2APushes;
    txResult.auto_oversight_dispatches = pushItems.map(p => ({ dispatch_id: p.dispatch?.id, branch_key: p.dispatch?.branch_key }));
    await drainA2ADispatchPushes(actor, pushItems);
  }
  return txResult;
}

export async function reportBranchMilestone(actor, workflowId, rawInput) {
  const input = z.object({
    branch_key: z.string().min(1).max(32),
    run_label: z.string().trim().min(1).max(160).default('阶段进展上报'),
    summary: z.string().trim().min(1).max(8000),
    tokens_delta: z.number().int().min(0).max(50_000_000).default(0),
    has_progress: z.boolean().optional(),
    metric: metricSchema.optional(),
    config: z.record(z.string(), z.unknown()).default({}),
    evidence_ref: z.string().trim().max(800).default(''),
    session_id: z.string().trim().max(80).optional(),
    session_url: z.string().trim().max(300).optional(),
    step_id: z.string().trim().max(80).optional(),
    step_status: z.enum(['pending', 'running', 'done', 'waiting', 'blocked', 'skipped']).optional(),
    skill_node_id: z.string().trim().max(80).optional(),
    skill_sha256: z.string().trim().max(80).optional(),
    source: z.string().trim().max(80).optional(),
    visits: z.number().int().min(0).max(9999).optional(),
    artifact_path: z.string().trim().max(260).optional(),
    runtime_context: z.record(z.string(), z.unknown()).optional(),
    expected_objective_version: z.number().int().positive().optional(),
    expected_branch_epoch: z.number().int().positive().optional(),
  }).strict().parse(rawInput);

  const txRes = await transaction(async cx => {
    const workflow = await requireWorkflowAccess(cx, actor, workflowId, { write: true, lock: true });
    const perms = workflow._permissions;
    ensure(
      perms?.can_manage_workflow || perms?.editable_branch_keys?.includes(input.branch_key),
      'FORBIDDEN',
      perms?.access_role === 'overseer'
        ? '独立监管者仅可只读查看并在「独立监管与对抗」发送消息，禁止向流程图子任务上报进展或实验成绩'
        : `仅管理员、任务创建人或分支 ${input.branch_key} 的归属成员可上报该分支进展`,
      403,
    );
    // K03: Once a workflow is signed off (completed), late milestones MUST NOT alter current_best, steps, or active state until explicitly reopened!
    ensure(
      workflow.status !== 'completed',
      'WORKFLOW_COMPLETED',
      '工作流已独立验收结项，迟到的进展/实验上报已被拦截（冻结最优候选与步骤不可修改）；如需开启新一轮请先显式修改目标版本重开',
      409,
    );
    const branch = await one('SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2 FOR UPDATE', [workflowId, input.branch_key], cx);
    ensure(branch, 'NOT_FOUND', `未找到分支 ${input.branch_key}`, 404);
    ensure(!['cancelled', 'completed'].includes(branch.status), 'INVALID_STATE', `分支 ${branch.branch_key} 已处于终态 ${branch.status}`, 409);

    const isGoalPromptOnly = Boolean(
      workflow.objective_json
      && String(workflow.objective_json.goal_prompt || '').trim().length >= 4
      && workflow.objective_json.ttft_ms == null
      && workflow.objective_json.tpot_ms == null
      && workflow.objective_json.throughput_tps == null,
    );
    const hasMetricNums = Boolean(
      input.metric && (
        input.metric.ttft_ms != null
        || input.metric.tpot_ms != null
        || input.metric.throughput_tps != null
        || (isGoalPromptOnly && input.metric.accuracy_ok != null)
      ),
    );
    const incomingAttr = (input.runtime_context && typeof input.runtime_context === 'object'
      && input.runtime_context.operator_attribution && typeof input.runtime_context.operator_attribution === 'object')
      ? input.runtime_context.operator_attribution
      : null;

    // G05 & F05 & G04 & L15: Metric AND operator_attribution submissions MUST lock BOTH expected_objective_version AND expected_branch_epoch!
    if (hasMetricNums) {
      ensure(
        input.expected_objective_version != null,
        'EXPECTED_VERSION_REQUIRED',
        '上报性能指标必须携带目标版本号 expected_objective_version，以防旧目标成绩混入新版本',
        400,
      );
      ensure(
        input.expected_branch_epoch != null,
        'EXPECTED_EPOCH_REQUIRED',
        '上报性能指标必须携带分支当前代次 expected_branch_epoch，以防暂停或切流前的旧实验混入新代次',
        400,
      );
    }
    if (incomingAttr) {
      const attrVer = input.expected_objective_version ?? incomingAttr.objective_version;
      const attrEp = input.expected_branch_epoch ?? incomingAttr.branch_epoch;
      ensure(
        attrVer != null && Number.isSafeInteger(Number(attrVer)) && Number(attrVer) > 0,
        'EXPECTED_VERSION_REQUIRED',
        '上报算子归因证据必须携带目标版本号 expected_objective_version（或 operator_attribution.objective_version），以防迟到归因误记入当期',
        400,
      );
      ensure(
        attrEp != null && Number.isSafeInteger(Number(attrEp)) && Number(attrEp) > 0,
        'EXPECTED_EPOCH_REQUIRED',
        '上报算子归因证据必须携带分支代次 expected_branch_epoch（或 operator_attribution.branch_epoch），以防排队期旧归因误点亮新代次',
        400,
      );
      ensure(
        Number(attrVer) === Number(workflow.objective_version),
        'OBJECTIVE_VERSION_CONFLICT',
        `目标已更新至 v${workflow.objective_version}（算子归因基于 v${attrVer}），已拦截跨版本写入`,
        409,
        { current_version: workflow.objective_version },
      );
      ensure(
        Number(attrEp) === Number(branch.epoch),
        'BRANCH_EPOCH_CONFLICT',
        `分支 ${branch.branch_key} 代次已变更为 epoch ${branch.epoch}（算子归因基于 epoch ${attrEp}），已拦截迟到归因`,
        409,
        { current_epoch: branch.epoch },
      );
    }
    if (input.expected_objective_version != null) {
      ensure(
        Number(input.expected_objective_version) === Number(workflow.objective_version),
        'OBJECTIVE_VERSION_CONFLICT',
        `目标已更新至 v${workflow.objective_version}，当前成绩上报基于旧目标 v${input.expected_objective_version}，禁止将旧目标实验计入新版本；请核对新目标后重新提交`,
        409,
        { current_version: workflow.objective_version, current_objective: workflow.objective_json },
      );
    }
    if (input.expected_branch_epoch != null) {
      ensure(
        Number(input.expected_branch_epoch) === Number(branch.epoch),
        'BRANCH_EPOCH_CONFLICT',
        `分支 ${branch.branch_key} 代次已变更为 epoch ${branch.epoch}（上报基于 epoch ${input.expected_branch_epoch}），禁止将旧代次草稿直接作为当前有效成绩；请刷新核对后再提交`,
        409,
        { current_epoch: branch.epoch },
      );
    }

    // F04 & G02 & H01: Quarantined, unready formal/queued, OR never-started branches only save research records — NEVER promote or cancel other branches!
    const branchQLeases = await getQuarantinedLeases(cx, workflowId, branch.branch_key);
    const isBranchQuarantined = branch.status === 'quarantined' || branchQLeases.length > 0;
    const isNeverStarted = branch.runtime_context_json?.never_started === true;
    const isFormalUnready = (branch.track === 'track_formal' && !branch.design_ready) || branch.status === 'queued' || isNeverStarted;
    const isIneligibleSource = isBranchQuarantined || isFormalUnready;
    // G08 & K03: While waiting_review or completed, freeze the current submission snapshot!
    const isReviewFrozen = workflow.status === 'waiting_review' || workflow.status === 'completed';

    let experiment = null;
    let nextBest = workflow.current_best_json || {};
    // AR08: Detect contradiction between self-reported accuracy_ok=true and raw failure log/config/summary!
    const contradictionReason = (input.metric?.accuracy_ok === true)
      ? detectEvidenceContradiction({
          summary: input.summary,
          accuracyNote: input.metric?.accuracy_note || '',
          config: input.config,
          evidenceRef: input.evidence_ref,
        })
      : null;
    const effectiveAccuracyOk = contradictionReason ? false : (input.metric?.accuracy_ok ?? null);
    // AR03: Compute deterministic progress fingerprint & reject duplicate failures / explicit non-progress boilerplate!
    const normSummaryFp = String(input.summary || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    const metricFpPart = input.metric
      ? `${input.metric.ttft_ms ?? ''}|${input.metric.tpot_ms ?? ''}|${input.metric.throughput_tps ?? ''}|${effectiveAccuracyOk ?? ''}|${String(input.metric.accuracy_note || '').trim().slice(0, 100)}`
      : '';
    const progressFingerprint = createHash('sha256')
      .update(`${branch.branch_key}|${String(input.evidence_ref || '').trim()}|${metricFpPart}|${normSummaryFp}`)
      .digest('hex')
      .slice(0, 24);
    const dupMilestoneRow = await one(
      `SELECT id FROM tuning_events
       WHERE workflow_id=$1 AND branch_key=$2 AND kind='milestone'
         AND COALESCE((detail_json->>'objective_version')::int, $3) = $3
         AND detail_json->>'progress_fingerprint' = $4
       LIMIT 1`,
      [workflowId, branch.branch_key, Number(workflow.objective_version || 1), progressFingerprint],
      cx,
    );
    const isExplicitNoProgressText = /(?:没做尝试|未做尝试|不再继续|同一个错误|同样报错|没有新进展|无新进展|no\s+attempt|same\s+error\s+again)/i.test(normSummaryFp);
    const isDuplicateMilestone = Boolean(dupMilestoneRow);
    // M-3: Canonical measurement scope validation with non-breaking warning for unknown scope strings
    const rawScopeStr = String(input.config?.scope || '').trim();
    const scopeWarning = rawScopeStr && !MEASUREMENT_SCOPE_META[rawScopeStr]
      ? `未识别的测量口径 scope="${rawScopeStr}"（标准口径：${Object.keys(MEASUREMENT_SCOPE_META).join(', ')}）`
      : null;
    // F07 & K01 & AR08: Single shared evidence & scope qualification rule across write, recompute, convergence, and delivery!
    const hasEvidenceRef = isValidEvidenceRef(input.evidence_ref);
    const isExploratorySubmission = branch.track === 'track_fast' || isExploratoryConfig(input.config);
    const isVerifiedMetricSubmission = Boolean(
      !isIneligibleSource
      && !isReviewFrozen
      && !isExploratorySubmission
      && !contradictionReason
      && hasMetricNums
      && effectiveAccuracyOk === true
      && hasEvidenceRef,
    );
    const explicitProgressFlag = input.has_progress;
    let improved = explicitProgressFlag === false
      ? false
      : (!isDuplicateMilestone && !isExplicitNoProgressText && (hasEvidenceRef || hasMetricNums || explicitProgressFlag === true));
    const hasRealEngineeringProgress = Boolean(
      !isIneligibleSource
      && !isDuplicateMilestone
      && !isExplicitNoProgressText
      && !contradictionReason
      && explicitProgressFlag !== false
      && hasEvidenceRef,
    );
    let isDuplicateExperiment = false;

    if (hasMetricNums) {
      const baseNoteText = isBranchQuarantined
        ? `${input.metric.accuracy_note ? input.metric.accuracy_note + '；' : ''}分支处于故障隔离期，成绩仅暂存待核查，不参与最优评选与自动收敛`
        : isFormalUnready
          ? `${input.metric.accuracy_note ? input.metric.accuracy_note + '；' : ''}正式分支尚未通过 DESIGN_READY 准入门禁，仅保存研究记录，不参与最优评选、达标判定与自动收敛`
          : isReviewFrozen
            ? `${input.metric.accuracy_note ? input.metric.accuracy_note + '；' : ''}工作流待独立审核中，已保存为新候选实验，不改动当前送审单冻结的审核依据`
            : isExploratorySubmission
              ? `${input.metric.accuracy_note ? input.metric.accuracy_note + '；' : ''}快速探索/单算子口径仅作研究记录，不参与正式验收达标与自动收敛`
              : hasEvidenceRef
                ? (input.metric.accuracy_note || '')
                : `${input.metric.accuracy_note ? input.metric.accuracy_note + '；' : ''}缺少有效实测证据引用 (evidence_ref 须至少 3 字符)，仅作记录不参与自动达标与自动收敛`;
      const noteText = contradictionReason
        ? `${baseNoteText ? baseNoteText + '；' : ''}【证据冲突拦截】${contradictionReason}`
        : baseNoteText;
      const dupExpRow = await one(
        `SELECT id FROM tuning_experiments
         WHERE workflow_id=$1 AND branch_key=$2 AND objective_version=$3
           AND COALESCE(evidence_ref, '') = $4
           AND COALESCE(ttft_ms::text, '') = $5
           AND COALESCE(tpot_ms::text, '') = $6
           AND COALESCE(throughput_tps::text, '') = $7
           AND COALESCE(accuracy_ok::text, '') = $8
           AND COALESCE(accuracy_note, '') = $9
         LIMIT 1`,
        [
          workflowId,
          branch.branch_key,
          workflow.objective_version,
          String(input.evidence_ref || ''),
          input.metric.ttft_ms == null ? '' : String(input.metric.ttft_ms),
          input.metric.tpot_ms == null ? '' : String(input.metric.tpot_ms),
          input.metric.throughput_tps == null ? '' : String(input.metric.throughput_tps),
          effectiveAccuracyOk == null ? '' : String(effectiveAccuracyOk),
          noteText.slice(0, 400),
        ],
        cx,
      );
      isDuplicateExperiment = Boolean(dupExpRow);
      if (isDuplicateExperiment && effectiveAccuracyOk !== true) {
        improved = false;
      }
      experiment = await one(
        `INSERT INTO tuning_experiments(workflow_id, branch_key, run_label, objective_version, ttft_ms, tpot_ms, throughput_tps, accuracy_ok, accuracy_note, stale_for_objective, config_json, evidence_ref)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [
          workflowId, branch.branch_key, input.run_label, workflow.objective_version,
          input.metric.ttft_ms ?? null, input.metric.tpot_ms ?? null, input.metric.throughput_tps ?? null,
          effectiveAccuracyOk, noteText.slice(0, 400),
          isIneligibleSource || Boolean(contradictionReason),
          JSON.stringify({
            ...(input.config || {}),
            branch_epoch: branch.epoch,
            design_ready_at_report: Boolean(branch.design_ready),
            ...(scopeWarning ? { _scope_warning: scopeWarning } : {}),
            ...(contradictionReason ? { _contradiction_warning: contradictionReason } : {}),
          }),
          input.evidence_ref,
        ],
        cx,
      );
      if (!isIneligibleSource && !isReviewFrozen && !isExploratorySubmission && !contradictionReason) {
        // Deterministically recompute feasible-first order-independent best candidate for the CURRENT objective version!
        const recomputed = await recomputeCurrentBest(cx, workflowId, workflow.objective_version, workflow.objective_json);
        if (recomputed) {
          nextBest = recomputed;
          if (recomputed.experiment_id === experiment.id) improved = true;
        }
      }
    }
    // AR03: Reset lead's Watchdog #3 counter ONLY on genuinely new, non-duplicate, eligible progress (experiments OR verified engineering milestones)!
    const shouldResetSilenceCounter = Boolean(
      !isIneligibleSource
      && !contradictionReason
      && (
        (experiment && !isDuplicateExperiment && effectiveAccuracyOk !== false)
        || hasRealEngineeringProgress
      ),
    );
    if (shouldResetSilenceCounter) {
      await cx.query(
        `UPDATE tuning_branches
         SET runtime_context_json = (COALESCE(runtime_context_json, '{}'::jsonb) - 'auto_escalated_at' - 'auto_escalated_wait_id')
           || jsonb_build_object('consecutive_no_progress_pulses', 0)
         WHERE workflow_id=$1 AND (role='master' OR branch_key='lead')`,
        [workflowId],
      );
    }

    const gCfg = workflow.guardrail_config || { hard_token_cutoff: null, no_progress_review_rounds: 3, offline_failsafe_multiplier: 2 };
    const kRounds = Math.max(1, Number(gCfg.no_progress_review_rounds || 3));
    const failsafeRounds = kRounds * Math.max(2, Number(gCfg.offline_failsafe_multiplier || 2));
    const nextNoProgress = improved ? 0 : branch.no_progress_rounds + 1;
    let nextReviewPending = improved ? false : branch.guardrail_review_pending;
    let nextBranchStatus = branch.status;
    let guardrailNotice = null;

    // Fix #5 from v0.4.2: No hard token cutoff; Tier-1 review at K rounds, Tier-2 offline failsafe auto-pause at 2K rounds!
    if (nextNoProgress >= failsafeRounds && branch.guardrail_review_pending) {
      nextBranchStatus = 'paused_guardrail';
      nextReviewPending = true;
      guardrailNotice = 'failsafe_paused';
    } else if (nextNoProgress >= kRounds && !branch.guardrail_review_pending) {
      nextReviewPending = true;
      guardrailNotice = 'review_requested';
    }

    const nowIso = new Date().toISOString();
    const nextSteps = (input.step_id || input.skill_node_id)
      ? advanceStepFlow(branch.step_flow_json, branch, {
          stepId: input.step_id,
          skillNodeId: input.skill_node_id,
          skillSha256: input.skill_sha256,
          status: input.step_status || 'done',
          evidence: input.run_label + ': ' + input.summary.slice(0, 140),
          artifactPath: input.artifact_path || input.evidence_ref,
          objectiveVersion: workflow.objective_version,
          source: input.source || 'milestone',
          eventId: experiment?.id || input.run_label,
          visits: input.visits,
        })
      : (Array.isArray(branch.step_flow_json) && branch.step_flow_json.length
          ? branch.step_flow_json
          : buildSkillStepFlow({
              role: branch.role,
              track: branch.track,
              skills: branch.skills_json,
              design_ready: branch.design_ready,
              status: nextBranchStatus,
              objective_version: workflow.objective_version,
              branch_key: branch.branch_key,
              branch_epoch: branch.epoch,
            }));

    // J06 & K05 & L08: Advance single_boot_baseline -> parallel_explore ONLY when an actual comparable, complete, accuracy-passed, non-exploratory measured baseline lands (NO metric-less backdoor)!
    const baselineLanded = Boolean(
      hasMetricNums
      && hasEvidenceRef
      && !isIneligibleSource
      && (typeof branch === 'undefined' || branch.track !== 'track_fast')
      && input?.config?.scope !== 'exploratory'
      && input?.config?.exploratory !== true
      && input?.config?.acceptance_eligible !== false
      && input?.config?.is_baseline !== false
      && input?.metric?.accuracy_ok === true
      && (typeof workflow === 'undefined' || (
        (workflow?.objective_json?.ttft_ms == null || (input.metric.ttft_ms != null && Number.isFinite(Number(input.metric.ttft_ms)) && Number(input.metric.ttft_ms) > 0))
        && (workflow?.objective_json?.tpot_ms == null || (input.metric.tpot_ms != null && Number.isFinite(Number(input.metric.tpot_ms)) && Number(input.metric.tpot_ms) > 0))
        && (workflow?.objective_json?.throughput_tps == null || (input.metric.throughput_tps != null && Number.isFinite(Number(input.metric.throughput_tps)) && Number(input.metric.throughput_tps) > 0))
      )),
    );
    const goalCheck = evaluateGoalMet(workflow.objective_json, nextBest, workflow.objective_version);
    let nextWfStage = (workflow.stage === 'single_boot_baseline' && baselineLanded)
      ? 'parallel_explore'
      : workflow.stage;

    // J01 & J06 & J08 & K09 & L03 & L15: Protect control-plane external_job / stop_wait / first_started_epoch from ordinary milestones!
    const prevRt = (branch.runtime_context_json && Object.keys(branch.runtime_context_json).length)
      ? branch.runtime_context_json
      : defaultRuntimeContext(workflow.task_number, branch);
    const patchRt = input.runtime_context && typeof input.runtime_context === 'object' ? { ...input.runtime_context } : {};
    const safePatchRt = { ...patchRt };
    delete safePatchRt.external_job;
    delete safePatchRt.stop_wait;
    delete safePatchRt.stop_pending;
    delete safePatchRt.stop_unverified;
    delete safePatchRt.first_started_epoch;
    delete safePatchRt.never_started;
    delete safePatchRt.operator_attribution;
    delete safePatchRt.summary_meta;
    delete safePatchRt.structured_summary_meta;
    const nextRt = { ...defaultRuntimeContext(workflow.task_number, branch), ...prevRt, ...safePatchRt };
    const summaryEventId = String(experiment?.id || randomUUID());
    if (patchRt.structured_summary && typeof patchRt.structured_summary === 'object') {
      nextRt.structured_summary_source = patchRt.structured_summary_source || input.summary;
      nextRt.structured_summary_meta = {
        event_id: summaryEventId,
        objective_version: Number(workflow.objective_version),
        branch_epoch: Number(branch.epoch),
        at: nowIso,
        source_text: input.summary,
      };
    }
    if (patchRt.operator_attribution && typeof patchRt.operator_attribution === 'object' && !isIneligibleSource) {
      const incoming = patchRt.operator_attribution;
      const prevAttr = (prevRt.operator_attribution
        && Number(prevRt.operator_attribution.objective_version) === Number(workflow.objective_version)
        && Number(prevRt.operator_attribution.branch_epoch) === Number(branch.epoch))
        ? prevRt.operator_attribution
        : {};
      nextRt.operator_attribution = {
        ...prevAttr,
        ...incoming,
        objective_version: Number(input.expected_objective_version ?? incoming.objective_version),
        branch_epoch: Number(input.expected_branch_epoch ?? incoming.branch_epoch),
        branch_key: branch.branch_key,
        evidence_refs: {
          ...(prevAttr.evidence_refs && typeof prevAttr.evidence_refs === 'object' ? prevAttr.evidence_refs : {}),
          ...(incoming.evidence_refs && typeof incoming.evidence_refs === 'object' ? incoming.evidence_refs : {}),
        },
      };
    }
    // L03: NEVER allow ordinary milestone to overwrite active/current external_job or retired_job_ids — archive only!
    if (patchRt.external_job && typeof patchRt.external_job === 'object') {
      const notes = Array.isArray(prevRt.milestone_external_job_notes) ? prevRt.milestone_external_job_notes.slice(-9) : [];
      notes.push({
        archived_at: nowIso,
        run_label: input.run_label,
        job_id: patchRt.external_job.job_id || null,
        status: patchRt.external_job.status || null,
        summary: patchRt.external_job.summary || '',
      });
      nextRt.milestone_external_job_notes = notes;
    }
    if (patchRt.live_loop_round != null) {
      nextRt.live_objective_version = Number(patchRt.live_objective_version ?? workflow.objective_version);
      nextRt.live_epoch = Number(patchRt.live_epoch ?? branch.epoch);
    }
    nextRt.summary_meta = {
      text: input.summary,
      source: input.source || 'milestone',
      id: summaryEventId,
      objective_version: Number(workflow.objective_version),
      branch_epoch: Number(branch.epoch),
      stage: nextWfStage,
      at: nowIso,
    };
    const nextRtWithHistory = appendBranchReplyHistory(nextRt, {
      text: input.summary,
      source: input.source || 'milestone',
      at: nowIso,
      tokens_delta: input.tokens_delta || 0,
    });
    Object.assign(nextRt, nextRtWithHistory);

    const updatedBranch = await one(
      `UPDATE tuning_branches
       SET tokens_used=tokens_used+$2, no_progress_rounds=$3, guardrail_review_pending=$4,
           status=$5, last_summary=$6, latest_metric_json=COALESCE($7::jsonb, latest_metric_json),
           metric_objective_version=CASE WHEN $7::jsonb IS NOT NULL THEN $8 ELSE metric_objective_version END,
           session_id=COALESCE($9, session_id), session_url=COALESCE($10, session_url),
           step_flow_json=$11, runtime_context_json=$12,
           updated_at=now()
       WHERE id=$1 RETURNING *`,
      [
        branch.id, input.tokens_delta, nextNoProgress, nextReviewPending,
        nextBranchStatus, input.summary,
        input.metric ? JSON.stringify(input.metric) : null,
        workflow.objective_version,
        input.session_id || null, input.session_url || null,
        JSON.stringify(nextSteps), JSON.stringify(nextRt),
      ],
      cx,
    );

    const stoppedExploratory = [];

    if (goalCheck.met && workflow.status === 'running' && isVerifiedMetricSubmission) {
      nextWfStage = 'delivery_closeout';
      // Auto-stop non-essential exploratory Track-Fast branches ONLY when verified evidence meets current objective!
      const fastBranches = await many(
        `SELECT * FROM tuning_branches WHERE workflow_id=$1 AND track='track_fast' AND status IN ('running','idle','queued','waiting_answer')`,
        [workflowId],
        cx,
      );
      for (const fb of fastBranches) {
        const fbQ = await getQuarantinedLeases(cx, workflowId, fb.branch_key);
        if (fbQ.length > 0) continue;
        // K02: Auto-converging an exploratory branch MUST respect active/stale external jobs & in-flight LLM turns!
        const fbInFlight = await many(
          `SELECT id FROM tuning_dispatches WHERE workflow_id=$1 AND branch_key=$2 AND status='claimed' AND action IN ('dsh_turn','handoff_resume')`,
          [workflowId, fb.branch_key],
          cx,
        );
        const fbStop = await transitionBranchLeasesOnStop(cx, workflowId, fb, {
          hasInFlightLlm: fb.status === 'running' || fbInFlight.length > 0,
          mode: 'auto_cancel',
          reason: 'goal_achieved',
        });
        const fbNow = new Date().toISOString();
        const fbPrevEj = fb.runtime_context_json?.external_job;
        const nextFbRt = {
          ...(fb.runtime_context_json || {}),
          cancel_reason: 'goal_achieved',
          auto_converged_at_version: workflow.objective_version,
          cancelled_at: fbNow,
          ...(fbStop.stop_wait ? { stop_pending: true, stop_wait: fbStop.stop_wait } : {}),
          ...(fbStop.stale_job_quarantined && fbPrevEj ? { external_job: { ...fbPrevEj, status: 'stale', updated_at: fbNow } } : {}),
          ...(fbStop.job_id && !fbStop.stale_job_quarantined && fbPrevEj ? { external_job: { ...fbPrevEj, stop_requested: true, stop_requested_at: fbNow } } : {}),
        };
        const fbNextSt = fbStop.stale_job_quarantined ? 'quarantined' : 'cancelled';
        const fbKeepNode = fbStop.stopping.length > 0 || fbStop.quarantined.length > 0;
        const fbSummary = fbStop.stale_job_quarantined
          ? fbStop.quarantine_reason
          : fbStop.stopping.length > 0
            ? `总目标已达成，已取消快速探索分支，${fbStop.stopping.length} 张卡位保持停止确认中 (stopping) 待停机回执后放卡`
            : '总目标已由实测证据达成，自动收敛非必要快速探索分支并释放卡位';
        const stopped = await one(
          `UPDATE tuning_branches
           SET status=$3, epoch=epoch+1,
               quarantine_reason=CASE WHEN $5 THEN $6 ELSE quarantine_reason END,
               current_resource_node=CASE WHEN $4 THEN current_resource_node ELSE NULL END,
               runtime_context_json=$2, last_summary=$7, updated_at=now()
           WHERE id=$1 RETURNING *`,
          [fb.id, JSON.stringify(nextFbRt), fbNextSt, fbKeepNode, fbStop.stale_job_quarantined, fbStop.quarantine_reason || null, fbSummary],
          cx,
        );
        stoppedExploratory.push(stopped.branch_key);
        await enqueueDispatch(cx, workflow, workflow.task_number, stopped, 'cancel_trial', { reason: 'goal_achieved' });
      }
    }

    // Invalidate prior closeout if a newer/better candidate superseded the closed-out candidate!
    const prevCoMs = workflow.closeout_json && typeof workflow.closeout_json === 'object' ? workflow.closeout_json : {};
    let nextCloseoutMs = prevCoMs;
    let closeoutInvalidatedNote = null;
    if (
      ['in_progress', 'completed'].includes(prevCoMs.status)
      && prevCoMs.candidate_experiment_id
      && nextBest?.experiment_id
      && String(nextBest.experiment_id) !== String(prevCoMs.candidate_experiment_id)
    ) {
      closeoutInvalidatedNote = `最优候选已更新为「${nextBest.run_label || nextBest.experiment_id}」，原基于「${prevCoMs.candidate_run_label || prevCoMs.candidate_experiment_id}」的交付收尾复现包已自动失效，请针对新候选重新收尾`;
      nextCloseoutMs = {
        ...prevCoMs,
        status: 'invalidated',
        revision: Number(prevCoMs.revision || 0) + 1,
        invalidated_reason: closeoutInvalidatedNote,
        invalidated_at: new Date().toISOString(),
      };
    }

    // A02: Invalidate existing waiver if a different candidate became current_best (prevents Candidate A waiver authorizing Candidate B!)
    let nextWaiverMs = workflow.waiver_json;
    let waiverInvalidatedNote = null;
    if (
      nextWaiverMs
      && typeof nextWaiverMs === 'object'
      && Number(nextWaiverMs.objective_version) === Number(workflow.objective_version)
      && nextWaiverMs.invalidated_for_candidate !== true
      && nextBest?.experiment_id
      && String(nextWaiverMs.candidate_experiment_id || '') !== String(nextBest.experiment_id)
    ) {
      waiverInvalidatedNote = `最优候选已更新为「${nextBest.run_label || nextBest.experiment_id}」，原针对「${nextWaiverMs.candidate_run_label || nextWaiverMs.candidate_experiment_id || '旧状态'}」登记的人工豁免已自动失效，请重新核对`;
      nextWaiverMs = {
        ...nextWaiverMs,
        invalidated_for_candidate: true,
        invalidated_reason: waiverInvalidatedNote,
        invalidated_at: new Date().toISOString(),
      };
    }

    const updatedWf = await one(
      `UPDATE tuning_workflows SET current_best_json=$2, stage=$3, closeout_json=$4, waiver_json=$5, updated_at=now() WHERE id=$1 RETURNING *`,
      [workflowId, JSON.stringify(nextBest), nextWfStage, JSON.stringify(nextCloseoutMs), nextWaiverMs ? JSON.stringify(nextWaiverMs) : null],
      cx,
    );
    const guardrailState = await refreshGuardrailTotals(cx, workflowId);

    if (waiverInvalidatedNote) {
      await emitTuningEvent(cx, updatedWf, actor.id, updatedBranch.branch_key, 'waiver_invalidated_by_candidate_change', waiverInvalidatedNote, {
        old_candidate_id: workflow.waiver_json?.candidate_experiment_id || null,
        new_candidate_id: nextBest?.experiment_id || null,
        new_run_label: nextBest?.run_label || null,
      });
    }

    if (closeoutInvalidatedNote) {
      await emitTuningEvent(cx, updatedWf, actor.id, updatedBranch.branch_key, 'closeout_invalidated', closeoutInvalidatedNote, {
        old_candidate_id: prevCoMs.candidate_experiment_id,
        new_candidate_id: nextBest?.experiment_id || null,
        new_run_label: nextBest?.run_label || null,
      });
    }

    await emitTuningEvent(cx, updatedWf, actor.id, updatedBranch.branch_key, 'milestone', `${updatedBranch.branch_key}: ${input.run_label}`, {
      summary: input.summary,
      tokens_delta: input.tokens_delta,
      has_progress: improved,
      has_real_progress: hasRealEngineeringProgress,
      progress_fingerprint: progressFingerprint,
      objective_version: Number(workflow.objective_version || 1),
      evidence_ref: input.evidence_ref || '',
      ineligible_source: Boolean(isIneligibleSource),
      duplicate_milestone: isDuplicateMilestone,
      contradiction_reason: contradictionReason || null,
      metric: input.metric ? { ...input.metric, accuracy_ok: effectiveAccuracyOk } : null,
      goal_met: goalCheck.met,
      stopped_exploratory: stoppedExploratory,
    });
    const wfRulesMs = resolveWorkflowRules(updatedWf, workflow.task_number);
    const cpNode = updatedBranch.current_resource_node
      || (Array.isArray(updatedBranch.dies_json) && updatedBranch.dies_json[0]?.server)
      || (typeof input.config?.server === 'string' ? input.config.server : null)
      || (typeof input.config?.node === 'string' ? input.config.node : null);
    const cpSummary = formatMilestoneCheckpointSummary({
      branchKey: updatedBranch.branch_key,
      branchTitle: updatedBranch.title,
      runLabel: input.run_label,
      summary: input.summary,
      metric: input.metric || null,
      objective: updatedWf.objective_json,
      node: cpNode,
      storageRoot: wfRulesMs.storage_root,
      evidenceRef: input.evidence_ref,
      harness: updatedBranch.harness,
    });
    const branchStagePrefix = updatedBranch.role === 'master' ? '主控汇总' : `子任务进展 (${updatedBranch.branch_key})`;
    await syncTuningCheckpointToTaskTx(cx, updatedWf, {
      memberId: updatedBranch.assignee_member_id || actor.id || updatedWf.created_by,
      branchKey: updatedBranch.branch_key,
      stage: `${branchStagePrefix} · ${input.run_label}`.slice(0, 120),
      kind: 'progress',
      reportedState: updatedWf.status === 'paused' ? 'paused' : 'working',
      summary: cpSummary,
      node: cpNode,
      workdir: `${wfRulesMs.storage_root}/${updatedBranch.branch_key}`,
      evidenceDir: input.evidence_ref || `${wfRulesMs.storage_root}/${updatedBranch.branch_key}`,
      cardIds: Array.isArray(updatedBranch.dies_json) ? updatedBranch.dies_json.map(d => `${d.server}:Die${d.die}`) : [],
      decisions: goalCheck.met ? ['本轮实测指标已满足当前目标阈值，准备进入交付收尾'] : [],
      nextActions: stoppedExploratory.length ? [`已自动收敛非必要探索分支：${stoppedExploratory.join('、')}`] : [],
      source: actor.source === 'web' ? 'web' : 'mcp',
      collaboration: `${updatedBranch.branch_key} (${String(updatedBranch.harness || 'dsh').toUpperCase()}) · 目标 v${updatedWf.objective_version}`,
    });

    if (guardrailNotice === 'review_requested') {
      await emitTuningEvent(cx, updatedWf, actor.id, updatedBranch.branch_key, 'guardrail_review_requested',
        `Token 柔性守护提醒：分支 ${updatedBranch.branch_key} 连续 ${nextNoProgress} 轮无进展（无硬性断电），请主控复核`,
        { no_progress_rounds: nextNoProgress, threshold: kRounds, failsafe_at: failsafeRounds });
    } else if (guardrailNotice === 'failsafe_paused') {
      await enqueueDispatch(cx, updatedWf, workflow.task_number, updatedBranch, 'pause_branch', { reason: 'guardrail_offline_failsafe' });
      await emitTuningEvent(cx, updatedWf, actor.id, updatedBranch.branch_key, 'guardrail_failsafe_paused',
        `Token 二级兜底保护：分支 ${updatedBranch.branch_key} 达 ${nextNoProgress} 轮无进展且未收到人工复核，已自动安全暂停（可一键恢复）`,
        { no_progress_rounds: nextNoProgress, failsafe_threshold: failsafeRounds });
    }

    // Autonomous A2A Oversight Event Triggers (zero human clicking needed!)
    const autoOvPushes = [];
    const wfWithNum = { ...updatedWf, task_number: workflow.task_number };
    if (wfWithNum.status === 'running') {
      if (guardrailNotice === 'review_requested' || nextNoProgress >= Math.max(2, kRounds - 1)) {
        const effPushes = await maybeTriggerAutoOversightTx(cx, wfWithNum, actor.id, {
          focus: 'efficiency_correction',
          triggerKind: 'no_progress_guardrail',
          triggerKey: `eff:${updatedBranch.branch_key}:v${workflow.objective_version}:r${nextNoProgress}`,
          branchKey: updatedBranch.branch_key,
          customNote: `分支 ${updatedBranch.branch_key} 已连续 ${nextNoProgress} 轮无实质性能提升，请判断是否存在钻牛角尖或低价值内耗，并给出止损/转向建议`,
        });
        autoOvPushes.push(...effPushes);
      }
      if (hasMetricNums) {
        // Check if this measured milestone addresses an acknowledged finding -> auto reverify!
        const ackedFindings = await many(
          `SELECT * FROM tuning_oversight_findings
           WHERE workflow_id=$1 AND objective_version=$2 AND status='acknowledged'
             AND (target_scope=$3 OR target_scope='workflow')
           ORDER BY updated_at DESC LIMIT 3`,
          [workflowId, workflow.objective_version, updatedBranch.branch_key],
          cx,
        );
        for (const af of ackedFindings) {
          const revPushes = await maybeTriggerAutoOversightTx(cx, wfWithNum, actor.id, {
            onlyOverseerId: af.overseer_id,
            focus: 'verification_recheck',
            triggerKind: 'verification_recheck',
            triggerKey: `reverify_ms:${af.id}:${experiment?.id || Date.now()}`,
            branchKey: updatedBranch.branch_key,
            reverifyFinding: af,
            customNote: `分支 ${updatedBranch.branch_key} 已提交新实测里程碑「${input.run_label}」（TTFT=${input.metric?.ttft_ms}, TPOT=${input.metric?.tpot_ms}, TPS=${input.metric?.throughput_tps}, 精度=${input.metric?.accuracy_ok}, 证据=${input.evidence_ref || '无'}），请核查原发现是否已实质闭环`,
            bypassCooldown: true,
          });
          autoOvPushes.push(...revPushes);
        }
        // A13 Q17 & Q22: Check accuracy_ok === false FIRST, and evaluate THIS experiment's goal status (NEVER tag accuracy_ok=false as milestone_goal_met!)
        const thisExpMeetsGoal = Boolean(
          isVerifiedMetricSubmission
          && input.metric?.accuracy_ok === true
          && evaluateGoalMet(workflow.objective_json, { ...input.metric, objective_version: workflow.objective_version }, workflow.objective_version).met,
        );
        const isAccFail = input.metric?.accuracy_ok === false;
        if (isAccFail || thisExpMeetsGoal || improved) {
          const triggerKind = isAccFail
            ? 'milestone_accuracy_fail'
            : (thisExpMeetsGoal ? 'milestone_goal_met' : 'milestone_new_best');
          const focusKind = isAccFail ? 'adversarial_test' : 'evidence_audit';
          const triggerReasons = [
            ...(isAccFail ? ['accuracy_fail'] : []),
            ...(thisExpMeetsGoal ? ['goal_met'] : []),
            ...(improved && !isAccFail ? ['new_best'] : []),
          ];
          const msPushes = await maybeTriggerAutoOversightTx(cx, wfWithNum, actor.id, {
            focus: focusKind,
            triggerKind,
            triggerReasons,
            triggerKey: `ms:${triggerKind}:${experiment?.id || `${updatedBranch.branch_key}_${Date.now()}`}`,
            branchKey: updatedBranch.branch_key,
            customNote: `分支 ${updatedBranch.branch_key} 上报实测「${input.run_label}」（TTFT=${input.metric?.ttft_ms}, TPOT=${input.metric?.tpot_ms}, TPS=${input.metric?.throughput_tps}, acc=${input.metric?.accuracy_ok}, ref=${input.evidence_ref || '无'}），请对抗核查口径、尾延迟与证据真实性`,
            bypassCooldown: isAccFail || thisExpMeetsGoal,
          });
          autoOvPushes.push(...msPushes);
        }
      }
    }

    return {
      workflow: { ...updatedWf, guardrail_state: guardrailState },
      branch: updatedBranch,
      experiment,
      goal_evaluation: goalCheck,
      guardrail_notice: guardrailNotice,
      stopped_exploratory: stoppedExploratory,
      ...(scopeWarning ? { scope_warning: scopeWarning } : {}),
      ...(autoOvPushes.length ? { __postA2APushes: autoOvPushes } : {}),
    };
  });
  if (txRes && Array.isArray(txRes.__postA2APushes)) {
    const pushItems = txRes.__postA2APushes;
    delete txRes.__postA2APushes;
    txRes.auto_oversight_dispatches = pushItems.map(p => ({ dispatch_id: p.dispatch?.id, branch_key: p.dispatch?.branch_key }));
    await drainA2ADispatchPushes(actor, pushItems);
  }
  return txRes;
}

// Runner endpoints: claim pending dispatches, ack execution (with stale/error quarantine protection!), and export CodexWeb projection
export async function runnerClaimDispatches(actor, runnerId, limit = 10, targetAgentId = null) {
  await ensureTuningSchema();
  return transaction(async cx => {
    // Supersede any queued execution dispatches whose workflow/branch is paused/quarantined/completed, unready formal, or older objective/epoch!
    const supersededOnClaim = await many(
      `UPDATE tuning_dispatches d
       SET status='superseded', updated_at=now()
       FROM tuning_branches b
       JOIN tuning_workflows w ON w.id = b.workflow_id
       WHERE d.workflow_id=b.workflow_id AND d.branch_key=b.branch_key
         AND d.status='pending'
         AND (
           d.epoch < b.epoch
           OR b.status='completed'
           OR (
             d.action NOT IN ('pause_branch', 'cancel_trial', 'stop_workflow')
             AND (
               w.status IN ('paused', 'completed')
               OR (w.status = 'waiting_review' AND d.action IN ('dsh_turn', 'handoff_resume', 'resume_branch'))
               OR b.status IN ('paused', 'paused_guardrail', 'quarantined', 'cancelled', 'queued')
               OR (b.track = 'track_formal' AND b.design_ready = false)
               OR COALESCE((b.runtime_context_json->>'never_started')::boolean, false) = true
               OR COALESCE(d.objective_version, (d.payload_json->>'objective_version')::int, w.objective_version) < w.objective_version
             )
           )
         )
       RETURNING d.id, d.workflow_id, d.branch_key`,
      [],
      cx,
    );
    if (supersededOnClaim.length) {
      await reconcileSupersededRunningBranchesTx(cx, supersededOnClaim);
    }
    const managedPublicOrigin = (process.env.HUB_CODEXWEB_URL || (hasBuiltinDevCodexWeb ? 'https://172.16.111.100:18788' : '')).replace(/\/$/, '');
    const rows = targetAgentId
      ? await many(
          `UPDATE tuning_dispatches d
           SET status='claimed', claimed_by=$1, updated_at=now()
           WHERE d.id IN (
             SELECT id FROM tuning_dispatches WHERE status='pending' AND target_agent_id=$3 ORDER BY created_at ASC LIMIT $2 FOR UPDATE SKIP LOCKED
           )
           RETURNING *`,
          [runnerId, Math.min(20, Math.max(1, limit)), targetAgentId],
          cx,
        )
      : await many(
          `UPDATE tuning_dispatches d
           SET status='claimed', claimed_by=$1, updated_at=now()
           WHERE d.id IN (
             SELECT d2.id
             FROM tuning_dispatches d2
             LEFT JOIN agents a ON a.id::text = d2.target_agent_id
             WHERE d2.status='pending'
               AND (
                 d2.target_agent_id = 'managed-default'
                 OR a.id IS NULL
                 OR a.kind = 'managed'
                 OR COALESCE(a.external_url, '') = ''
                 OR rtrim(a.external_url, '/') = $3
               )
             ORDER BY d2.created_at ASC LIMIT $2 FOR UPDATE OF d2 SKIP LOCKED
           )
           RETURNING *`,
          [runnerId, Math.min(20, Math.max(1, limit)), managedPublicOrigin],
          cx,
        );
    return { dispatches: rows };
  });
}

// F01: Pre-execution authorization fence — runner MUST call right before sending ANY turn into DSH/Codex/AGY!
// When `opts.mid_turn === true` (polling while turn is already running), we report `{ authorized: false }` WITHOUT
// prematurely marking the dispatch `superseded` so the runner's final cancel ack can record exact real incurred tokens ONCE!
export async function runnerAuthorizeDispatch(actor, dispatchId, opts = {}) {
  const midTurn = Boolean(opts?.mid_turn);
  await ensureTuningSchema();
  const txRes = await transaction(async cx => {
    // Unified lock order (workflows -> branches -> dispatches) to prevent 40P01 AB/BA deadlocks!
    const dMeta = await one('SELECT id, workflow_id, branch_key FROM tuning_dispatches WHERE id=$1', [dispatchId], cx);
    ensure(dMeta, 'NOT_FOUND', '未找到下发指令', 404);
    const workflow = await one('SELECT w.*, t.number AS task_number FROM tuning_workflows w JOIN tasks t ON t.id=w.task_id WHERE w.id=$1 FOR UPDATE', [dMeta.workflow_id], cx);
    const branch = workflow
      ? await one('SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2 FOR UPDATE', [dMeta.workflow_id, dMeta.branch_key], cx)
      : null;
    const d = await one('SELECT * FROM tuning_dispatches WHERE id=$1 FOR UPDATE', [dispatchId], cx);
    if (!d) return { authorized: false, reason: 'workflow_or_branch_deleted' };
    if (!workflow) {
      if (!midTurn) {
        await cx.query(`UPDATE tuning_dispatches SET status='superseded', updated_at=now() WHERE id=$1`, [dispatchId]);
      }
      return { authorized: false, reason: 'workflow_or_branch_deleted' };
    }
    // A03 Q12: Terminal dispatch (acked / failed / superseded) is NEVER re-authorized for ANY mode (including oversight_mode)!
    if (['acked', 'failed', 'superseded'].includes(d.status)) {
      return { authorized: false, reason: `dispatch_terminal:${d.status}`, objective_version: workflow.objective_version };
    }
    // Independent Colleague Oversight Dispatch Authorization (A03 Q01/Q12 + A13 Q05!)
    if (d.payload_json?.extra?.oversight_mode === true) {
      const ovId = String(d.payload_json?.extra?.overseer_id || '');
      const ov = ovId ? await one('SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2 FOR UPDATE', [ovId, dMeta.workflow_id], cx) : null;
      const dispGrantId = d.payload_json?.codexweb_grant_id ? String(d.payload_json.codexweb_grant_id) : '';
      const ovGrant = ov?.codexweb_grant_id
        ? await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [ov.codexweb_grant_id], cx)
        : null;
      const grantMismatch = Boolean(dispGrantId && (!ovGrant || String(ov.codexweb_grant_id) !== dispGrantId));
      const dObjVer = d.objective_version != null
        ? Number(d.objective_version)
        : (d.payload_json?.objective_version != null ? Number(d.payload_json.objective_version) : null);
      const staleObjective = dObjVer != null && dObjVer < Number(workflow.objective_version);
      const manualModeStopped = Boolean(d.payload_json?.extra?.auto_triggered === true && ov && ov.auto_mode === false);
      const revFid = d.payload_json?.extra?.reverify_finding_id ? String(d.payload_json.extra.reverify_finding_id) : '';
      let reverifyAlreadyClosed = false;
      if (revFid) {
        const revRow = await one(`SELECT status FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2`, [revFid, dMeta.workflow_id], cx);
        if (!revRow || ['resolved', 'dismissed'].includes(revRow.status)) {
          reverifyAlreadyClosed = true;
        }
      }
      const ovBlocked = !ov || ov.status !== 'active' || !ovGrant || grantMismatch || staleObjective || manualModeStopped || ['paused', 'completed'].includes(workflow.status) || reverifyAlreadyClosed;
      if (ovBlocked) {
        const reason = !ov || ov.status !== 'active'
          ? 'overseer_not_active'
          : (!ovGrant || grantMismatch)
            ? 'codexweb_grant_revoked'
            : staleObjective
              ? `objective_version_changed:v${dObjVer}<v${workflow.objective_version}`
              : manualModeStopped
                ? 'overseer_manual_only'
                : reverifyAlreadyClosed
                  ? 'finding_already_resolved'
                  : `workflow_${workflow.status}`;
        const postA2APushes = [];
        if (!midTurn) {
          await cx.query(
            `UPDATE tuning_dispatches SET status='superseded', result_json=COALESCE(result_json,'{}'::jsonb)||$2::jsonb, updated_at=now() WHERE id=$1`,
            [dispatchId, JSON.stringify({ superseded_pre_exec: true, reason, checked_at: new Date().toISOString() })],
          );
          // A03 + A06: Immediately drain queued current-version oversight trigger (e.g. objective_changed v2!) once stale v1 is superseded!
          if (staleObjective && ov && ov.status === 'active' && workflow.status === 'running') {
            const drained = await drainQueuedOversightTriggerTx(cx, workflow, ov, actor.id);
            if (drained) postA2APushes.push(drained);
          }
        }
        return {
          authorized: false,
          reason,
          objective_version: workflow.objective_version,
          ...(postA2APushes.length ? { __postA2APushes: postA2APushes } : {}),
        };
      }
      return {
        authorized: true,
        epoch: d.epoch,
        objective_version: workflow.objective_version,
        workflow_status: workflow.status,
        branch_status: 'active',
        session_id: ov.session_id || null,
      };
    }
    if (!branch) {
      if (!midTurn) {
        await cx.query(`UPDATE tuning_dispatches SET status='superseded', updated_at=now() WHERE id=$1`, [dispatchId]);
      }
      return { authorized: false, reason: 'workflow_or_branch_deleted' };
    }
    const isStopAction = ['pause_branch', 'cancel_trial', 'stop_workflow'].includes(d.action);
    if (['acked', 'failed', 'superseded'].includes(d.status)) {
      return { authorized: false, reason: `dispatch_terminal:${d.status}` };
    }
    if (!isStopAction) {
      const dispGrantId = d.payload_json?.codexweb_grant_id ? String(d.payload_json.codexweb_grant_id) : '';
      let grantRevoked = false;
      if (dispGrantId) {
        const gRow = await one(`SELECT status FROM tuning_codexweb_grants WHERE id=$1`, [dispGrantId], cx);
        if (!gRow || gRow.status !== 'active' || String(branch.codexweb_grant_id || '') !== dispGrantId) {
          grantRevoked = true;
        }
      }
      const staleEpoch = Number(d.epoch) < Number(branch.epoch);
      const dObjVer = d.objective_version != null
        ? Number(d.objective_version)
        : (d.payload_json?.objective_version != null ? Number(d.payload_json.objective_version) : null);
      const staleObjective = dObjVer != null && dObjVer < Number(workflow.objective_version);
      const wfStopped = ['paused', 'completed'].includes(workflow.status);
      const wfWaitingReview = workflow.status === 'waiting_review' && ['dsh_turn', 'handoff_resume', 'resume_branch'].includes(d.action);
      const brStopped = ['paused', 'paused_guardrail', 'quarantined', 'cancelled', 'completed'].includes(branch.status);
      const formalUnready = (branch.track === 'track_formal' && !branch.design_ready)
        || branch.status === 'queued'
        || branch.runtime_context_json?.never_started === true;
      const isCloseoutDisp = d.payload_json?.extra?.closeout_mode === true;
      const dispCandId = d.payload_json?.extra?.candidate_experiment_id ? String(d.payload_json.extra.candidate_experiment_id) : '';
      const liveCandIdAuth = workflow.current_best_json?.experiment_id ? String(workflow.current_best_json.experiment_id) : '';
      const closeoutCandSuperseded = Boolean(isCloseoutDisp && dispCandId && liveCandIdAuth && dispCandId !== liveCandIdAuth);
      const blocked = midTurn
        ? (grantRevoked || staleEpoch || wfStopped || brStopped || formalUnready)
        : (grantRevoked || staleEpoch || staleObjective || closeoutCandSuperseded || wfStopped || wfWaitingReview || brStopped || formalUnready);
      if (blocked) {
        const reason = grantRevoked
          ? 'codexweb_grant_revoked'
          : wfStopped
            ? `workflow_${workflow.status}`
            : wfWaitingReview
              ? 'workflow_waiting_review'
              : brStopped
                ? `branch_${branch.status}`
                : formalUnready
                  ? 'design_ready_required'
                  : closeoutCandSuperseded
                    ? `closeout_candidate_superseded:${dispCandId.slice(0, 8)}!=${liveCandIdAuth.slice(0, 8)}`
                    : staleObjective
                      ? `objective_version_changed:v${dObjVer}<v${workflow.objective_version}`
                      : `stale_epoch:${d.epoch}<${branch.epoch}`;
        if (!midTurn) {
          await cx.query(
            `UPDATE tuning_dispatches SET status='superseded', result_json=$2, updated_at=now() WHERE id=$1`,
            [dispatchId, JSON.stringify({ superseded_pre_exec: true, reason, checked_at: new Date().toISOString() })],
          );
        }
        return { authorized: false, reason, epoch: branch.epoch, objective_version: workflow.objective_version };
      }
    }
    return {
      authorized: true,
      epoch: d.epoch,
      objective_version: workflow.objective_version,
      workflow_status: workflow.status,
      branch_status: branch.status,
      session_id: branch.session_id || null,
    };
  });
  if (txRes && Array.isArray(txRes.__postA2APushes)) {
    const pushes = txRes.__postA2APushes;
    delete txRes.__postA2APushes;
    await drainA2ADispatchPushes(actor, pushes);
  }
  return txRes;
}

export async function runnerAckDispatch(actor, dispatchId, rawInput) {
  await ensureTuningSchema();
  const input = z.object({
    ok: z.boolean(),
    ack_epoch: z.number().int().positive(),
    session_id: z.string().trim().max(120).optional(),
    session_url: z.string().trim().max(300).optional(),
    summary: z.string().trim().max(4000).optional(),
    raw_output: z.string().max(65000).optional(),
    async_finalized: z.boolean().optional(),
    oversight_verdict: z.record(z.string(), z.unknown()).optional(),
    rectification_report: z.record(z.string(), z.unknown()).optional(),
    tokens_delta: z.number().int().min(0).max(10_000_000_000).optional(),
    model_turn_executed: z.boolean().optional(),
    model_fallback_note: z.string().trim().max(500).optional(),
    usage_unconfirmed: z.boolean().optional(),
    usage_unconfirmed_reason: z.string().trim().max(120).optional(),
    stop_status: z.enum(['completed', 'stop_confirmed', 'stop_unverified', 'timeout_unverified']).optional(),
    live_running: z.boolean().optional(),
    waiting_input: z.boolean().optional(),
    queued_during_run: z.boolean().optional(),
    queue_pruned: z.number().int().min(0).max(500).optional(),
    delivered_warning_ids: z.array(z.string().max(80)).max(20).optional(),
    delivered_rules_version: z.number().int().positive().optional(),
    tool_audit: z.record(z.string(), z.unknown()).optional(),
    transient_gateway_error: z.boolean().optional(),
    error: z.string().trim().max(500).optional(),
  }).strict().parse(rawInput);

  const txRes = await transaction(async cx => {
    // Unified lock order (workflows -> branches -> dispatches) to prevent 40P01 AB/BA deadlocks!
    const dMeta = await one('SELECT id, workflow_id, branch_key FROM tuning_dispatches WHERE id=$1', [dispatchId], cx);
    ensure(dMeta, 'NOT_FOUND', '未找到下发指令', 404);
    const workflow = await one(
      `SELECT w.*, t.number AS task_number FROM tuning_workflows w JOIN tasks t ON t.id=w.task_id WHERE w.id=$1 FOR UPDATE`,
      [dMeta.workflow_id],
      cx,
    );
    ensure(workflow, 'NOT_FOUND', '所属工作流已不存在', 404);
    const branch = await one(
      `SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2 FOR UPDATE`,
      [dMeta.workflow_id, dMeta.branch_key],
      cx,
    );
    const d = await one('SELECT * FROM tuning_dispatches WHERE id=$1 FOR UPDATE', [dispatchId], cx);
    ensure(d, 'NOT_FOUND', '未找到下发指令', 404);

    // F02 & F09: Terminal dispatch is 100% IDEMPOTENT — duplicate ok/failure replay NEVER alters leases, branch status, or token totals!
    // Exception: Async Codex/AGY oversight dispatch that initially acked with live_running=true may finalize ONCE with async_finalized=true when the turn finishes.
    const isAsyncOversightFinalize = Boolean(
      d.status === 'acked'
      && d.payload_json?.extra?.oversight_mode === true
      && d.result_json?.live_running === true
      && !d.result_json?.async_finalized
      && input.async_finalized === true,
    );
    if (['acked', 'failed', 'superseded'].includes(d.status) && !isAsyncOversightFinalize) {
      await emitTuningEvent(cx, workflow, actor.id, d.branch_key, 'dispatch_ack_duplicate_ignored',
        `忽略已终结指令 (${d.id.slice(0, 8)} · ${d.status}) 的重复回执（不重复记账、不修改租约）`,
        { dispatch_id: dispatchId, existing_status: d.status, incoming_ok: input.ok, incoming_tokens_delta: input.tokens_delta || 0 });
      return { ok: d.status === 'acked', duplicate: true, superseded: d.status === 'superseded', quarantined: false, branch };
    }

    // Independent Colleague Oversight Dispatch Ack: fence stale objective/manual-mode, parse verdict, auto-register/resolve, bounce waiting_review, multi-blocker challenge & drain queue!
    if (d.payload_json?.extra?.oversight_mode === true) {
      const ovId = String(d.payload_json?.extra?.overseer_id || '');
      const extraOv = d.payload_json?.extra || {};
      let ovUpdated = ovId
        ? await one(`SELECT * FROM tuning_overseers WHERE id=$1 AND workflow_id=$2 FOR UPDATE`, [ovId, workflow.id], cx)
        : null;
      const dObjVer = d.objective_version != null
        ? Number(d.objective_version)
        : (d.payload_json?.objective_version != null ? Number(d.payload_json.objective_version) : null);
      const isStaleObj = dObjVer != null && dObjVer < Number(workflow.objective_version);
      const isPausedOrDone = ['paused', 'completed'].includes(workflow.status);
      const isManualStopped = Boolean(extraOv.auto_triggered === true && ovUpdated && ovUpdated.auto_mode === false);
      const dispGrantId = d.payload_json?.codexweb_grant_id ? String(d.payload_json.codexweb_grant_id) : '';
      const isGrantRevoked = Boolean(dispGrantId && (!ovUpdated || ovUpdated.status !== 'active' || String(ovUpdated.codexweb_grant_id || '') !== dispGrantId));

      // A03 Q01 + A13 Q05: Stale-version, paused/completed, manual-stopped, or grant-revoked oversight receipts NEVER pollute the current objective version!
      if (isStaleObj || isPausedOrDone || isManualStopped || isGrantRevoked) {
        const lateReason = isStaleObj
          ? `objective_version_changed:v${dObjVer}<v${workflow.objective_version}`
          : isManualStopped
            ? 'overseer_manual_only'
            : isGrantRevoked
              ? 'codexweb_grant_revoked'
              : `workflow_${workflow.status}`;
        await cx.query(
          `UPDATE tuning_dispatches SET status='superseded', ack_epoch=$2, result_json=$3, updated_at=now() WHERE id=$1`,
          [dispatchId, input.ack_epoch, JSON.stringify({
            ...input,
            raw_output: input.raw_output ? String(input.raw_output).slice(0, 4000) : undefined,
            superseded_late_reason: lateReason,
            verdict_discarded: true,
          })],
        );
        await refreshGuardrailTotals(cx, workflow.id);
        await emitTuningEvent(cx, workflow, actor.id, null, 'oversight_late_superseded',
          `已拦截过期/作废的监管回执（原因：${lateReason} · 保留已消耗 ${Number(input.tokens_delta || 0)} tok 账目，不向目标 v${workflow.objective_version} 写入旧判定）`,
          { dispatch_id: dispatchId, overseer_id: ovId, reason: lateReason, dispatch_objective_version: dObjVer, current_objective_version: workflow.objective_version, tokens_delta: Number(input.tokens_delta || 0) });
        const postLatePushes = [];
        if (isStaleObj && ovUpdated && ovUpdated.status === 'active' && workflow.status === 'running') {
          const drainedLate = await drainQueuedOversightTriggerTx(cx, workflow, ovUpdated, actor.id);
          if (drainedLate) postLatePushes.push(drainedLate);
        }
        return {
          ok: false,
          superseded: true,
          reason: lateReason,
          quarantined: false,
          overseer: ovUpdated,
          ...(postLatePushes.length ? { __postA2APushes: postLatePushes } : {}),
        };
      }

      const statusToSet = input.ok ? 'acked' : 'failed';
      await cx.query(
        `UPDATE tuning_dispatches SET status=$2, ack_epoch=$3, result_json=$4, updated_at=now() WHERE id=$1`,
        [dispatchId, statusToSet, input.ack_epoch, JSON.stringify({ ...input, raw_output: input.raw_output ? String(input.raw_output).slice(0, 4000) : undefined })],
      );
      // A12: Always refresh workflow Token Ledger so oversight tokens immediately enter workflow total_tokens!
      await refreshGuardrailTotals(cx, workflow.id);

      // Async Codex/AGY oversight dispatch: turn has just launched and is still running — record pending_async_review so worker finalizes verdict upon completion instead of falsely flagging verdict_missing!
      if (input.ok && input.live_running === true && !input.async_finalized && !input.oversight_verdict && ovUpdated) {
        const nextAutoSt = {
          ...(ovUpdated.auto_state_json && typeof ovUpdated.auto_state_json === 'object' ? ovUpdated.auto_state_json : {}),
          pending_async_review: {
            dispatch_id: dispatchId,
            session_id: input.session_id || ovUpdated.session_id || null,
            focus: extraOv.focus || 'adversarial_test',
            trigger_kind: extraOv.trigger_kind || 'manual',
            started_at: new Date().toISOString(),
          },
        };
        const inFlightReceipt = {
          dispatch_id: dispatchId,
          ok: true,
          in_flight: true,
          focus: extraOv.focus || 'adversarial_test',
          trigger_kind: extraOv.trigger_kind || 'manual',
          auto_triggered: Boolean(extraOv.auto_triggered),
          model_turn_executed: true,
          tokens_delta: Number(input.tokens_delta || 0),
          session_id: input.session_id || ovUpdated.session_id || null,
          summary: String(input.summary || `${String(ovUpdated.harness || 'codex').toUpperCase()} 正在异步执行独立监管审查…`).slice(0, 1200),
          verdict_parsed: false,
          verdict_missing: false,
          started_at: new Date().toISOString(),
        };
        ovUpdated = await one(
          `UPDATE tuning_overseers
           SET session_id=COALESCE($2, session_id),
               session_url=COALESCE($3, session_url),
               last_review_summary=$4,
               last_review_receipt_json=$5,
               auto_state_json=$6,
               updated_at=now()
           WHERE id=$1 RETURNING *`,
          [ovUpdated.id, input.session_id || null, input.session_url || null, inFlightReceipt.summary, JSON.stringify(inFlightReceipt), JSON.stringify(nextAutoSt)],
          cx,
        );
        return { ok: true, async_in_flight: true, quarantined: false, overseer: ovUpdated };
      }

      const toolAudit = input.tool_audit && typeof input.tool_audit === 'object' ? input.tool_audit : null;
      const hasScopeViolation = Boolean(toolAudit?.scope_violation === true);
      if (hasScopeViolation) {
        const crossRefs = Array.isArray(toolAudit.cross_task_reads) ? toolAudit.cross_task_reads.slice(0, 8) : [];
        await emitTuningEvent(cx, workflow, actor.id, null, 'oversight_scope_violation',
          `🚫 独立监管 Agent (@${extraOv.overseer_member_id || 'colleague'}) 触发跨任务隔离违规（当前 TASK-${workflow.task_number}，越界引用：${crossRefs.map(x => typeof x === 'string' ? x : (x?.ref || x?.task || JSON.stringify(x))).join('、') || '跨任务目录'}），已拦截本轮判定生效`,
          { dispatch_id: dispatchId, overseer_id: ovId, task_number: workflow.task_number, tool_audit: toolAudit });
      }
      const fullText = String(input.raw_output || input.summary || '');
      const parsedVerdict = input.ok && !hasScopeViolation
        ? (input.oversight_verdict && typeof input.oversight_verdict === 'object'
            ? input.oversight_verdict
            : extractStructuredBlock(fullText, 'am-oversight-verdict'))
        : null;
      // A13 Q08/Q19: Explicitly flag when model executed a turn but omitted parseable am-oversight-verdict JSON!
      const verdictMissing = Boolean(
        input.ok
        && !hasScopeViolation
        && input.model_turn_executed === true
        && extraOv.auto_apply_verdict !== false
        && !parsedVerdict,
      );

      let activeWf = workflow;
      const openedFindings = [];
      const resolvedFindings = [];
      let reopenedFinding = null;
      let escalatedFinding = null;
      let a2aChallengeDispatch = null;
      const a2aChallengeDispatches = [];
      const postA2APushes = [];

      const canApplyVerdict = Boolean(
        parsedVerdict
        && ovUpdated
        && ovUpdated.status === 'active'
        && extraOv.auto_apply_verdict !== false
        && !['paused', 'completed'].includes(activeWf.status),
      );

      if (canApplyVerdict) {
        const validCats = new Set(['plan_critique', 'efficiency_correction', 'evidence_audit', 'adversarial_test']);
        const validSevs = new Set(['blocker', 'warning', 'advice']);
        const items = Array.isArray(parsedVerdict.findings) ? parsedVerdict.findings.slice(0, 5) : [];

        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const fAction = String(item.action || 'open').trim().toLowerCase();
          if (fAction === 'resolve' || fAction === 'dismiss') {
            const targetFid = String(item.finding_id || extraOv.reverify_finding_id || '').trim();
            if (!targetFid) continue;
            // Strict OVERSEER_ONLY_CLOSE: overseer agent can ONLY close findings owned by THIS overseer record!
            const fRow = await one(
              `SELECT * FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2 AND overseer_id=$3 FOR UPDATE`,
              [targetFid, activeWf.id, ovUpdated.id],
              cx,
            );
            if (!fRow || !['open', 'acknowledged'].includes(fRow.status)) continue;
            const nextSt = fAction === 'dismiss' ? 'dismissed' : 'resolved';
            const resNote = String(item.resolution_note || parsedVerdict.summary || '监管 Agent 已复核整改证据并确认闭环').trim().slice(0, 800);
            const fClosed = await one(
              `UPDATE tuning_oversight_findings
               SET status=$2, resolution_note=$3, resolved_by=$4, resolved_mode='overseer_agent', resolved_at=now(), updated_at=now()
               WHERE id=$1 RETURNING *`,
              [fRow.id, nextSt, resNote, ovUpdated.overseer_member_id],
              cx,
            );
            resolvedFindings.push(fClosed);
            await emitTuningEvent(cx, activeWf, ovUpdated.overseer_member_id, fRow.target_scope === 'workflow' ? null : fRow.target_scope, 'oversight_finding_resolved',
              `🤖 监管 Agent (@${ovUpdated.overseer_member_id}) 已自主复核并${nextSt === 'dismissed' ? '撤回' : '闭环关闭'}发现「${fRow.title}」：${resNote.slice(0, 120)}`,
              { finding_id: fRow.id, severity: fRow.severity, decision: nextSt, resolved_mode: 'overseer_agent', dispatch_id: dispatchId });
            if (activeWf.created_by && activeWf.created_by !== ovUpdated.overseer_member_id) {
              await notify(cx, activeWf.task_id, activeWf.created_by, 'tuning_oversight_resolved', `tuning:ov_res_auto:${fRow.id}`, {
                workflow_id: activeWf.id,
                task_number: activeWf.task_number,
                finding_id: fRow.id,
                by_member_id: ovUpdated.overseer_member_id,
                message: `🤖 独立监管 Agent (@${ovUpdated.overseer_member_id}) 已自主复核闭环 TASK-${activeWf.task_number} 发现「${fRow.title}」`,
                url: `/tuning/${activeWf.id}?tab=oversight`,
              });
            }
          } else if (fAction === 'open') {
            const title = String(item.title || '').trim().slice(0, 160);
            const critique = String(item.critique || '').trim().slice(0, 2000);
            if (title.length < 3 || critique.length < 6) continue;
            const severity = validSevs.has(String(item.severity || '')) ? String(item.severity) : 'warning';
            const rawCat = String(item.category || extraOv.focus || 'adversarial_test');
            const category = validCats.has(rawCat) ? rawCat : 'evidence_audit';
            let tScope = String(item.target_scope || extraOv.target_scope || ovUpdated.scope || 'workflow').trim() || 'workflow';
            if (tScope !== 'workflow') {
              const scExists = await one(`SELECT branch_key FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [activeWf.id, tScope], cx);
              if (!scExists) tScope = 'workflow';
            }
            const recAction = String(item.recommended_action || '').trim().slice(0, 800);
            const evRef = String(item.evidence_ref || '').trim().slice(0, 400);
            // Dedupe against existing active findings with same title under same overseer + objective_version
            const dupF = await one(
              `SELECT id FROM tuning_oversight_findings
               WHERE workflow_id=$1 AND overseer_id=$2 AND objective_version=$3
                 AND status IN ('open','acknowledged') AND lower(title)=lower($4) LIMIT 1`,
              [activeWf.id, ovUpdated.id, activeWf.objective_version, title],
              cx,
            );
            if (dupF) continue;
            const createdF = await one(
              `INSERT INTO tuning_oversight_findings(id, workflow_id, overseer_id, overseer_member_id, objective_version, target_scope, category, severity, title, critique, recommended_action, evidence_ref, status, authored_by, source_dispatch_id)
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'open','overseer_agent',$13) RETURNING *`,
              [randomUUID(), activeWf.id, ovUpdated.id, ovUpdated.overseer_member_id, Number(activeWf.objective_version || 1), tScope, category, severity, title, critique, recAction, evRef, dispatchId],
              cx,
            );
            openedFindings.push(createdF);
            await emitTuningEvent(cx, activeWf, ovUpdated.overseer_member_id, tScope === 'workflow' ? null : tScope, 'oversight_finding_submitted',
              `🤖 监管 Agent 自主登记 [${severity === 'blocker' ? '阻断级' : severity === 'warning' ? '纠偏警告' : '改进建议'}] ${title} (@${ovUpdated.overseer_member_id} · v${activeWf.objective_version})`,
              { finding_id: createdF.id, overseer_id: ovUpdated.id, category, severity, target_scope: tScope, authored_by: 'overseer_agent', dispatch_id: dispatchId });
            const alertTargets = new Set([activeWf.created_by].filter(Boolean));
            if (tScope !== 'workflow') {
              const scRow = await one(`SELECT assignee_member_id FROM tuning_branches WHERE workflow_id=$1 AND branch_key=$2`, [activeWf.id, tScope], cx);
              if (scRow?.assignee_member_id) alertTargets.add(scRow.assignee_member_id);
            }
            for (const uid of alertTargets) {
              if (uid === ovUpdated.overseer_member_id) continue;
              await notify(cx, activeWf.task_id, uid, 'tuning_oversight_finding', `tuning:ov_find_auto:${createdF.id}:${uid}`, {
                workflow_id: activeWf.id,
                task_number: activeWf.task_number,
                finding_id: createdF.id,
                severity,
                by_member_id: ovUpdated.overseer_member_id,
                message: `🤖 独立监管 Agent (@${ovUpdated.overseer_member_id}) 自主登记了 [${severity === 'blocker' ? '阻断级·拦截送审' : severity === 'warning' ? '纠偏警告' : '改进建议'}]「${title}」（TASK-${activeWf.task_number}）`,
                url: `/tuning/${activeWf.id}?tab=oversight`,
              });
            }
          }
        }

        // A01 Q20: If an autonomous oversight verdict opens ANY blocker while the workflow is waiting_review, bounce it back to running immediately!
        const firstNewBlocker = openedFindings.find(f => f.severity === 'blocker');
        if (firstNewBlocker && activeWf.status === 'waiting_review') {
          activeWf = await bounceWaitingReviewOnBlockerTx(cx, activeWf, ovUpdated.overseer_member_id, firstNewBlocker);
        }

        // Handle autonomous re-challenge on verification_recheck
        const verdictCode = String(parsedVerdict.verdict || '').trim().toLowerCase();
        if (verdictCode === 'reopen_challenge' && extraOv.reverify_finding_id && resolvedFindings.length === 0) {
          const rf = await one(
            `SELECT * FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2 AND overseer_id=$3 FOR UPDATE`,
            [String(extraOv.reverify_finding_id), activeWf.id, ovUpdated.id],
            cx,
          );
          if (rf && ['open', 'acknowledged'].includes(rf.status)) {
            const maxRounds = Math.max(1, Number(ovUpdated.max_auto_debate_rounds || 3));
            const nextRound = Number(rf.debate_rounds || 0) + 1;
            const challengeNote = String(parsedVerdict.a2a_challenge?.message || parsedVerdict.summary || '监管 Agent 复核认为整改证据尚不充分').trim().slice(0, 600);
            if (nextRound >= maxRounds) {
              const escAppend = `\n[第${nextRound}轮复核未通过·已转人工裁决] ${challengeNote}`;
              escalatedFinding = await one(
                `UPDATE tuning_oversight_findings
                 SET status='open', debate_rounds=$2::int, escalated_to_human=true,
                     critique=left(critique || $3::text, 1950),
                     updated_at=now()
                 WHERE id=$1 RETURNING *`,
                [rf.id, nextRound, escAppend],
                cx,
              );
              await emitTuningEvent(cx, activeWf, ovUpdated.overseer_member_id, rf.target_scope === 'workflow' ? null : rf.target_scope, 'oversight_debate_escalated',
                `🔔 监管发现「${rf.title}」A2A 自主交锋已达上限 (${nextRound}/${maxRounds} 轮) 仍未收敛，已停止自动互发并升级人工同事裁决`,
                { finding_id: rf.id, debate_rounds: nextRound, max_auto_debate_rounds: maxRounds });
              for (const uid of new Set([activeWf.created_by, ovUpdated.overseer_member_id].filter(Boolean))) {
                await notify(cx, activeWf.task_id, uid, 'tuning_oversight_escalated', `tuning:ov_esc:${rf.id}:r${nextRound}:${uid}`, {
                  workflow_id: activeWf.id,
                  task_number: activeWf.task_number,
                  finding_id: rf.id,
                  by_member_id: ovUpdated.overseer_member_id,
                  message: `🔔 TASK-${activeWf.task_number} 监管发现「${rf.title}」A2A 自主交锋已满 ${nextRound} 轮仍未收敛，请人工介入裁决`,
                  url: `/tuning/${activeWf.id}?tab=oversight`,
                });
              }
            } else {
              const reopenAppend = `\n[第${nextRound}轮复核追问] ${challengeNote}`;
              reopenedFinding = await one(
                `UPDATE tuning_oversight_findings
                 SET status='open', debate_rounds=$2::int,
                     critique=left(critique || $3::text, 1950),
                     updated_at=now()
                 WHERE id=$1 RETURNING *`,
                [rf.id, nextRound, reopenAppend],
                cx,
              );
              await emitTuningEvent(cx, activeWf, ovUpdated.overseer_member_id, rf.target_scope === 'workflow' ? null : rf.target_scope, 'oversight_reverify_challenged',
                `🤖 监管 Agent 复核驳回并追问发现「${rf.title}」（第 ${nextRound}/${maxRounds} 轮）：${challengeNote.slice(0, 120)}`,
                { finding_id: rf.id, debate_rounds: nextRound, max_auto_debate_rounds: maxRounds });
            }
          }
        }

        // Strategy 2 (Severity-Gated Interruption) + A06 (Multi-Blocker Routing & Chaining):
        // - Immediate A2A challenge fires for: reopenedFinding + ALL opened blockers (+ urgent warnings ONLY when challengeSpec.urgent === true).
        // - Ordinary non-urgent warnings/advice stay in findings and ride asynchronously inside buildOverlayBrief on the branch's next normal turn (0 extra LLM turns!).
        const challengeSpec = parsedVerdict.a2a_challenge && typeof parsedVerdict.a2a_challenge === 'object' ? parsedVerdict.a2a_challenge : null;
        const urgentCandidates = [];
        if (reopenedFinding) urgentCandidates.push(reopenedFinding);
        for (const f of openedFindings) {
          if (f.severity === 'blocker' && !urgentCandidates.some(u => u.id === f.id)) {
            urgentCandidates.push(f);
          }
        }
        if (urgentCandidates.length === 0 && challengeSpec?.urgent === true) {
          const wUrgent = openedFindings.find(f => f.severity === 'warning');
          if (wUrgent) urgentCandidates.push(wUrgent);
        }
        // A06 chaining: If a blocker was just resolved and no new urgent findings appeared, automatically pick up any remaining unchallenged open blocker!
        if (urgentCandidates.length === 0 && resolvedFindings.length > 0 && !escalatedFinding && ovUpdated.auto_mode === true && activeWf.status === 'running') {
          const pendingNextBlocker = await one(
            `SELECT * FROM tuning_oversight_findings
             WHERE workflow_id=$1 AND overseer_id=$2 AND objective_version=$3
               AND severity='blocker' AND status='open' AND COALESCE(debate_rounds, 0) = 0
             ORDER BY created_at ASC LIMIT 1`,
            [activeWf.id, ovUpdated.id, activeWf.objective_version],
            cx,
          );
          if (pendingNextBlocker) urgentCandidates.push(pendingNextBlocker);
        }

        const shouldChallenge = Boolean(
          ovUpdated.auto_mode === true
          && activeWf.status === 'running'
          && !escalatedFinding
          && (extraOv.auto_triggered === true || extraOv.auto_dispatch_challenge === true)
          && (urgentCandidates.length > 0 || (challengeSpec && challengeSpec.urgent === true && String(challengeSpec.message || '').trim().length >= 6)),
        );
        if (shouldChallenge) {
          const maxRounds = Math.max(1, Number(ovUpdated.max_auto_debate_rounds || 3));
          const canExecBr = (brRow) => Boolean(
            brRow
            && ['running', 'idle'].includes(brRow.status)
            && !(brRow.track === 'track_formal' && !brRow.design_ready)
            && brRow.runtime_context_json?.never_started !== true,
          );
          // Lead-First Oversight Routing (先主控裁决防互踩):
          // ALL urgent A2A oversight challenges route to Master Coordinator (`lead`) FIRST — NEVER bypass `lead`
          // to directly push direction changes into subtasks (`fw-main`, `op-fast-1`, etc.)!
          // `lead` can reply directly with evidence OR arbitrate & forward authorized instructions to subtasks (including colleague-delegated branches).
          const eligibleFindings = [];
          for (const f of urgentCandidates) {
            const curD = Number(f.debate_rounds || 0);
            if (!reopenedFinding || f.id !== reopenedFinding.id) {
              if (curD >= maxRounds) {
                await cx.query(`UPDATE tuning_oversight_findings SET escalated_to_human=true, updated_at=now() WHERE id=$1`, [f.id]);
                continue;
              }
            }
            eligibleFindings.push(f);
          }
          const hasUrgentFreeChallenge = eligibleFindings.length === 0
            && challengeSpec?.urgent === true
            && String(challengeSpec.message || '').trim().length >= 6;

          if (eligibleFindings.length > 0 || hasUrgentFreeChallenge) {
            const leadBr = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key='lead' FOR UPDATE`, [activeWf.id], cx);
            if (!canExecBr(leadBr)) {
              await emitTuningEvent(
                cx,
                activeWf,
                ovUpdated.overseer_member_id,
                'lead',
                'oversight_lead_arbitration_deferred',
                `监管 Agent 已登记 ${eligibleFindings.length} 项待裁决阻断，但主控 lead 当前为 ${leadBr?.status || '不可执行'} 状态；按「先主控裁决防互踩」规则暂不绕过主控直接下发子任务`,
                {
                  overseer_id: ovUpdated.id,
                  finding_ids: eligibleFindings.map(f => f.id),
                  lead_status: leadBr?.status || null,
                  routing_policy: 'lead_first_arbitration',
                },
              );
            } else {
              const affectedSet = new Set();
              for (const f of eligibleFindings) {
                if (f.target_scope && f.target_scope !== 'workflow') affectedSet.add(f.target_scope);
              }
              if (challengeSpec?.affected_branch && challengeSpec.affected_branch !== 'workflow') {
                affectedSet.add(String(challengeSpec.affected_branch).trim());
              }
              if (challengeSpec?.target_branch && challengeSpec.target_branch !== 'lead' && challengeSpec.target_branch !== 'workflow') {
                affectedSet.add(String(challengeSpec.target_branch).trim());
              }
              const affectedBranches = [...affectedSet];
              const affectedRows = affectedBranches.length
                ? await many(
                    `SELECT branch_key, title, status, assignee_member_id, delegation_status FROM tuning_branches WHERE workflow_id=$1 AND branch_key = ANY($2)`,
                    [activeWf.id, affectedBranches],
                    cx,
                  )
                : [];
              const affectedOwnerSummary = affectedRows.length
                ? affectedRows.map(r => `${r.branch_key}[${r.status}${r.assignee_member_id ? ` · 同事委派 @${r.assignee_member_id}` : ' · 本人执行'}]`).join('、')
                : '整体工作流';

              const primaryFinding = eligibleFindings[0] || null;
              let maxRoundUsed = 1;
              for (const bf of eligibleFindings) {
                const curD = Number(bf.debate_rounds || 0);
                const nr = (reopenedFinding && bf.id === reopenedFinding.id) ? curD : (curD + 1);
                if (nr > maxRoundUsed) maxRoundUsed = nr;
                if (!reopenedFinding || bf.id !== reopenedFinding.id) {
                  await cx.query(`UPDATE tuning_oversight_findings SET debate_rounds=$2, updated_at=now() WHERE id=$1`, [bf.id, nr]);
                }
              }
              const findingsSummaryLines = eligibleFindings.map((bf, idx) => (
                `${idx + 1}. 发现编号：${bf.id}｜涉及范围：${bf.target_scope || 'workflow'}｜级别：${bf.severity.toUpperCase()}｜标题：${bf.title}\n   质疑：${bf.critique.slice(0, 420)}${bf.recommended_action ? `\n   建议：${bf.recommended_action.slice(0, 260)}` : ''}`
              ));
              const challengeMsg = eligibleFindings.length > 1
                ? `本次共有 ${eligibleFindings.length} 项阻断级发现需主控统一裁决：\n${findingsSummaryLines.join('\n')}`
                : String(
                    challengeSpec?.message
                    || (primaryFinding ? `针对[${primaryFinding.severity} · 涉及 ${primaryFinding.target_scope || 'workflow'}]「${primaryFinding.title}」：${primaryFinding.critique}。建议动作：${primaryFinding.recommended_action || '请补充客观证据并整改'}` : ''),
                  ).trim().slice(0, 1200);
              const firstAffectedSub = affectedBranches.find(k => k !== 'lead') || 'fw-main';
              const rectSchemaExample = eligibleFindings.length > 1
                ? {
                    rectifications: eligibleFindings.map(bf => ({
                      finding_id: bf.id,
                      status: 'rectified',
                      action: 'direct_reply | delegate_branch（如需转发子任务整改请改填 delegate_branch 并填写 delegate_to_branch 与 instruction）',
                      delegate_to_branch: bf.target_scope && bf.target_scope !== 'workflow' && bf.target_scope !== 'lead' ? bf.target_scope : '',
                      instruction: '',
                      response: '主控裁决结论、直接举证内容或转发子任务理由',
                      evidence_ref: '相关证据路径或实验标识',
                    })),
                  }
                : {
                    finding_id: primaryFinding?.id || '',
                    status: 'rectified',
                    action: 'direct_reply | delegate_branch',
                    delegate_to_branch: firstAffectedSub,
                    instruction: '仅当 action=delegate_branch 时填写：主控授权下发给该子任务的明确整改/补测指令',
                    response: '主控直接举证回应，或主控裁决转发理由',
                    evidence_ref: '相关证据路径或实验标识',
                  };
              const challengePrompt = [
                `【A2A 独立监管质疑 · 先主控裁决防互踩 · TASK-${activeWf.task_number} · 第 ${maxRoundUsed}/${maxRounds} 轮】`,
                `独立监管 Agent (@${ovUpdated.overseer_member_id} · ${ovUpdated.agent_name}) 提出需要立即裁决的质疑；按系统铁律未绕过主控直接打断子任务，全部交由主控 \`lead\` 统一裁决！`,
                `受影响分支概况：${affectedOwnerSummary}`,
                eligibleFindings.length === 1 && primaryFinding ? `发现编号：${primaryFinding.id}｜涉及范围：${primaryFinding.target_scope}｜级别：${primaryFinding.severity.toUpperCase()}｜标题：${primaryFinding.title}` : '',
                `质疑内容：${challengeMsg}`,
                eligibleFindings.length === 1 && primaryFinding?.recommended_action ? `监管建议动作：${primaryFinding.recommended_action}` : '',
                '',
                '主控裁决二选一（回复末尾必须附带 JSON 块）：',
                '1) 主控直接举证回应/澄清：设 `action: "direct_reply"`, `status: "rectified"` 并填写 `response` 与 `evidence_ref`，系统立即通知监管 Agent 复核；',
                '2) 主控采纳并授权转发对应子任务（含委派同事的分支）整改：设 `action: "delegate_branch"`, `delegate_to_branch: "<分支key>"`, `instruction: "<主控指令>"`，系统自动下发给对应子任务并在其完成后同步回主控与监管 Agent！',
                '```am-rectification',
                JSON.stringify(rectSchemaExample),
                '```',
              ].filter(Boolean).join('\n');
              const fIds = eligibleFindings.map(bf => bf.id);
              const dedupeHash = createHash('sha256').update(`${fIds.join(',') || dispatchId}:lead:r${maxRoundUsed}`).digest('hex').slice(0, 12);
              const dispCh = await enqueueDispatch(cx, activeWf, activeWf.task_number, leadBr, 'dsh_turn', {
                a2a_oversight_challenge: true,
                routing_policy: 'lead_first_arbitration',
                finding_id: primaryFinding?.id || null,
                finding_ids: fIds,
                affected_branches: affectedBranches,
                overseer_id: ovUpdated.id,
                overseer_member_id: ovUpdated.overseer_member_id,
                debate_round: maxRoundUsed,
                dsh_prompt: challengePrompt,
                prompt: challengePrompt,
                run_label: `主控先裁决监管质疑 (${eligibleFindings.length > 1 ? `${eligibleFindings.length}项阻断` : (primaryFinding?.title?.slice(0, 22) || '纠偏')})`,
                dedupe_suffix: `ovch-${dedupeHash}`,
              });
              if (dispCh) {
                if (!a2aChallengeDispatch) a2aChallengeDispatch = dispCh;
                a2aChallengeDispatches.push(dispCh);
                if (leadBr.codexweb_grant_id) {
                  const brGrant = await one(`SELECT * FROM tuning_codexweb_grants WHERE id=$1 AND status='active'`, [leadBr.codexweb_grant_id], cx);
                  if (brGrant) postA2APushes.push({ grant: brGrant, dispatch: dispCh });
                }
                await emitTuningEvent(cx, activeWf, ovUpdated.overseer_member_id, 'lead', 'oversight_a2a_challenge_dispatched',
                  `🤖 监管 Agent 已按「先主控裁决防互踩」原则将质疑投递至主控「lead」裁决（涉及：${affectedOwnerSummary} · ${fIds.length > 1 ? `合并 ${fIds.length} 项阻断 · ` : ''}第 ${maxRoundUsed}/${maxRounds} 轮）`,
                  {
                    overseer_id: ovUpdated.id,
                    finding_id: primaryFinding?.id || null,
                    finding_ids: fIds,
                    target_branch: 'lead',
                    affected_branches: affectedBranches,
                    routing_policy: 'lead_first_arbitration',
                    dispatch_id: dispCh.id,
                    debate_round: maxRoundUsed,
                  });
              }
            }
          }
        }
      }

      // H-3 & H-4: Strictly classify closeout oversight review outcome in closeout_json.oversight_review!
      // ONLY ok=true && model_turn_executed=true && !hasScopeViolation && parsedVerdict && valid passing verdict && 0 new blockers transitions to 'passed'!
      let closeoutReviewOutcome = null;
      if (ovUpdated) {
        const curCoForOv = activeWf.closeout_json && typeof activeWf.closeout_json === 'object' ? activeWf.closeout_json : null;
        const curOvRev = curCoForOv?.oversight_review && typeof curCoForOv.oversight_review === 'object' ? curCoForOv.oversight_review : null;
        const isCloseoutTrigger = extraOv.trigger_kind === 'closeout_completed';
        const existingRec = curOvRev?.reviews?.[String(ovUpdated.id)] || null;
        const canReconcileRetry = Boolean(
          extraOv.trigger_kind === 'manual'
          && extraOv.closeout_review_token && extraOv.closeout_review_token === curOvRev?.review_token
          && Number(extraOv.closeout_revision) === Number(curCoForOv?.revision)
          && curCoForOv?.status === 'completed'
          && Number(curOvRev?.objective_version || 0) === Number(activeWf.objective_version)
          && existingRec
          && !resolvedCloseoutReview(existingRec)
          && ['evidence_audit', 'adversarial_test'].includes(String(extraOv.focus || '')),
        );
        if (isCloseoutTrigger || canReconcileRetry) {
          const vCodeRaw = parsedVerdict ? String(parsedVerdict.verdict || '').trim().toLowerCase() : '';
          const newBlockers = openedFindings.filter(f => f.severity === 'blocker');
          let nextReviewSt = 'failed';
          let nextReviewReason = '';
          if (hasScopeViolation) {
            nextReviewSt = 'scope_violation';
            nextReviewReason = 'oversight_cross_task_scope_violation';
          } else if (!input.ok || input.model_turn_executed !== true) {
            nextReviewSt = 'failed';
            nextReviewReason = String(input.error || (!input.ok ? 'dispatch_failed' : 'model_not_executed')).slice(0, 200);
          } else if (verdictMissing || !parsedVerdict) {
            nextReviewSt = 'verdict_missing';
            nextReviewReason = 'missing_structured_verdict';
          } else if (!CLOSEOUT_PASSING_VERDICTS.has(vCodeRaw) && !CLOSEOUT_BLOCKING_VERDICTS.has(vCodeRaw)) {
            nextReviewSt = 'verdict_invalid';
            nextReviewReason = `invalid_verdict:${vCodeRaw || 'empty'}`;
          } else if (CLOSEOUT_BLOCKING_VERDICTS.has(vCodeRaw) || newBlockers.length > 0) {
            nextReviewSt = 'blocked';
            nextReviewReason = newBlockers.length > 0 ? 'oversight_blocker_opened' : `verdict_${vCodeRaw}`;
          } else {
            nextReviewSt = 'passed';
            nextReviewReason = vCodeRaw;
          }
          // For retry (non-closeout_completed manual review), only update if it either passed or hit a new failure/violation/block
          if (isCloseoutTrigger || nextReviewSt === 'passed' || hasScopeViolation) {
            closeoutReviewOutcome = { status: nextReviewSt, reason: nextReviewReason };
            await updateCloseoutOversightReviewTx(cx, activeWf.id, ovUpdated.id, (prev) => ({
              ...(prev || {}),
              overseer_id: ovUpdated.id,
              overseer_member_id: ovUpdated.overseer_member_id,
              status: nextReviewSt,
              reason: nextReviewReason,
              verdict: vCodeRaw || null,
              dispatch_id: dispatchId,
              model_turn_executed: input.model_turn_executed === true,
              blocker_finding_ids: newBlockers.map(f => f.id),
              tool_audit: toolAudit || null,
              updated_at: new Date().toISOString(),
            }), {
              expectedObjectiveVersion: Number(activeWf.objective_version),
              expectedReviewToken: extraOv.closeout_review_token || null,
              expectedCloseoutRevision: extraOv.closeout_revision || null,
            });
            // If a closeout review fails/misses verdict/violates scope while workflow was somehow in waiting_review, bounce it back to running!
            if (isCloseoutTrigger && nextReviewSt !== 'passed' && activeWf.status === 'waiting_review') {
              activeWf = await bounceWaitingReviewOnBlockerTx(cx, activeWf, ovUpdated.overseer_member_id, {
                id: dispatchId,
                severity: 'blocker',
                title: `交付收尾监管审查未通过(${nextReviewSt})`,
              });
            }
          }
        }
        if (resolvedFindings.length > 0) {
          await reconcileCloseoutBlockedReviewTx(cx, activeWf.id, ovUpdated.id, activeWf.objective_version);
        }

        const displaySummary = String(parsedVerdict?.summary || input.summary || input.error || '').slice(0, 1200);
        const receipt = {
          dispatch_id: dispatchId,
          ok: input.ok,
          focus: extraOv.focus || 'adversarial_test',
          trigger_kind: extraOv.trigger_kind || 'manual',
          auto_triggered: Boolean(extraOv.auto_triggered),
          model_turn_executed: input.model_turn_executed === true,
          tokens_delta: Number(input.tokens_delta || 0),
          session_id: input.session_id || null,
          summary: displaySummary,
          verdict_parsed: Boolean(parsedVerdict),
          verdict_missing: verdictMissing,
          verdict: parsedVerdict?.verdict || null,
          closeout_review_outcome: closeoutReviewOutcome,
          scope_violation: hasScopeViolation,
          tool_audit: toolAudit || null,
          findings_opened: openedFindings.map(f => ({ id: f.id, severity: f.severity, title: f.title })),
          findings_resolved: resolvedFindings.map(f => ({ id: f.id, status: f.status, title: f.title })),
          a2a_challenge_dispatch_id: a2aChallengeDispatch?.id || null,
          a2a_challenge_dispatch_ids: a2aChallengeDispatches.map(x => x.id),
          escalated_finding_id: escalatedFinding?.id || null,
          acked_at: new Date().toISOString(),
        };
        const cleanedAutoState = ovUpdated.auto_state_json && typeof ovUpdated.auto_state_json === 'object'
          ? { ...ovUpdated.auto_state_json }
          : {};
        if (cleanedAutoState.pending_async_review?.dispatch_id === dispatchId || input.async_finalized) {
          delete cleanedAutoState.pending_async_review;
        }
        ovUpdated = await one(
          `UPDATE tuning_overseers
           SET session_id=COALESCE($2, session_id),
               session_url=COALESCE($3, session_url),
               last_review_at=now(),
               last_review_summary=$4,
               last_review_receipt_json=$5,
               auto_state_json=$6,
               updated_at=now()
           WHERE id=$1 RETURNING *`,
          [ovUpdated.id, input.session_id || null, input.session_url || null, displaySummary || '监管 Agent 已完成本轮审查', JSON.stringify(receipt), JSON.stringify(cleanedAutoState)],
          cx,
        );
      }

      // A06: Drain next queued high-priority oversight trigger (e.g. milestone_accuracy_fail / closeout_completed / verification_recheck)!
      let drainedNext = null;
      if (ovUpdated && ovUpdated.status === 'active' && activeWf.status === 'running') {
        drainedNext = await drainQueuedOversightTriggerTx(cx, activeWf, ovUpdated, actor.id);
        if (drainedNext) postA2APushes.push(drainedNext);
      }

      await emitTuningEvent(cx, activeWf, actor.id, null, 'oversight_review_completed',
        `独立监管 Agent 完成审查回执 (@${extraOv.overseer_member_id || 'colleague'} · ${input.model_turn_executed ? `真实执行 ${input.tokens_delta || 0} tok` : '会话已绑定'}${verdictMissing ? ' · ⚠️ 未解析出结构化判定（可重试）' : ''}${openedFindings.length ? ` · 自主登记 ${openedFindings.length} 项发现` : ''}${resolvedFindings.length ? ` · 自主闭环 ${resolvedFindings.length} 项` : ''}${a2aChallengeDispatches.length ? ` · 已自动向 ${a2aChallengeDispatches.map(x => x.branch_key).join('/')} 发起 A2A 纠偏` : ''}${drainedNext ? ' · 已自动补单队列中的下一项关键审查' : ''})`,
        {
          dispatch_id: dispatchId,
          overseer_id: ovId,
          ok: input.ok,
          model_turn_executed: input.model_turn_executed === true,
          tokens_delta: input.tokens_delta || 0,
          verdict_parsed: Boolean(parsedVerdict),
          verdict_missing: verdictMissing,
          findings_opened: openedFindings.length,
          findings_resolved: resolvedFindings.length,
          a2a_challenge_dispatch_id: a2aChallengeDispatch?.id || null,
          a2a_challenge_dispatch_ids: a2aChallengeDispatches.map(x => x.id),
          drained_next_dispatch_id: drainedNext?.dispatch?.id || null,
        });
      return {
        ok: input.ok,
        quarantined: false,
        overseer: ovUpdated,
        autonomous_actions: {
          verdict_parsed: Boolean(parsedVerdict),
          verdict_missing: verdictMissing,
          scope_violation: hasScopeViolation,
          tool_audit: toolAudit || null,
          closeout_review_outcome: closeoutReviewOutcome,
          opened_findings: openedFindings,
          resolved_findings: resolvedFindings,
          reopened_finding: reopenedFinding,
          escalated_finding: escalatedFinding,
          a2a_challenge_dispatch: a2aChallengeDispatch,
          a2a_challenge_dispatches: a2aChallengeDispatches,
          drained_next_dispatch: drainedNext?.dispatch || null,
        },
        ...(postA2APushes.length ? { __postA2APushes: postA2APushes } : {}),
      };
    }

    ensure(branch, 'NOT_FOUND', `未找到分支 ${d.branch_key}`, 404);
    const isStopAction = ['pause_branch', 'cancel_trial', 'stop_workflow'].includes(d.action);
    const isStaleEpoch = Number(d.epoch) < Number(branch.epoch);
    const isStopUnverified = input.stop_status === 'stop_unverified' || input.stop_status === 'timeout_unverified';
    const baseRt = (branch.runtime_context_json && typeof branch.runtime_context_json === 'object') ? { ...branch.runtime_context_json } : {};
    if (input.usage_unconfirmed) {
      baseRt.usage_unconfirmed = true;
      baseRt.usage_unconfirmed_reason = input.usage_unconfirmed_reason || 'gateway_usage_unconfirmed';
      baseRt.usage_unconfirmed_at = new Date().toISOString();
      baseRt.usage_unconfirmed_dispatch_id = dispatchId;
    }

    // I02 & O01/O03/O04: An active/claimed dispatch reporting stop_unverified or timeout_unverified MUST quarantine & freeze active/stopping leases
    // EVEN IF force_pause just bumped branch.epoch by +1 while stopping that exact turn (never freezes a fresh newer active epoch >= d.epoch+2)!
    const appliesToCurrentStop = isStopUnverified && (
      Number(d.epoch) === Number(branch.epoch)
      || ((branch.status === 'paused' || workflow.status === 'paused') && Number(branch.epoch) <= Number(d.epoch) + 1)
    );
    if (appliesToCurrentStop) {
      const reason = `停机/取消未获网关确认 (${d.action} · ${input.stop_status}): ${input.error || '远端会话可能仍在运行'} — 冻结卡位转入 quarantined 待核查`;
      await cx.query(
        `UPDATE tuning_dispatches SET status='failed', ack_epoch=$2, result_json=$3, updated_at=now() WHERE id=$1`,
        [dispatchId, input.ack_epoch, JSON.stringify({ ...input, quarantined: true, reason })],
      );
      const frozenSteps = freezeRunningSteps(branch.step_flow_json, reason);
      baseRt.stop_pending = false;
      baseRt.stop_unverified = true;
      const qBranch = await one(
        `UPDATE tuning_branches SET status='quarantined', quarantine_reason=$2, step_flow_json=$4, runtime_context_json=$5, last_summary=$3, updated_at=now() WHERE id=$1 RETURNING *`,
        [branch.id, reason, reason, JSON.stringify(frozenSteps), JSON.stringify(baseRt)],
        cx,
      );
      await cx.query(
        `UPDATE tuning_leases SET state='quarantined', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND state IN ('active','stopping')`,
        [d.workflow_id, d.branch_key],
      );
      await emitTuningEvent(cx, workflow, actor.id, d.branch_key, 'dispatch_quarantined', reason, {
        dispatch_id: dispatchId,
        ack_epoch: input.ack_epoch,
        dispatch_epoch: d.epoch,
        stop_status: input.stop_status,
        usage_unconfirmed: Boolean(input.usage_unconfirmed),
      });
      return { ok: false, quarantined: true, branch: qBranch };
    }

    // F02: Check stale generation (d.epoch < branch.epoch) BEFORE !input.ok so a late failure from an old epoch NEVER freezes a new epoch's active leases!
    const isPausedOrTerminalBranch = branch.status === 'completed'
      || branch.status === 'quarantined'
      || (!isStopAction && (workflow.status === 'paused' || branch.status === 'paused' || branch.status === 'paused_guardrail'));

    if (isStaleEpoch || isPausedOrTerminalBranch) {
      await cx.query(
        `UPDATE tuning_dispatches SET status='superseded', ack_epoch=$2, result_json=$3, updated_at=now() WHERE id=$1`,
        [dispatchId, input.ack_epoch, JSON.stringify({ ...input, superseded: true, stale_epoch: isStaleEpoch, branch_tokens_applied: true })],
      );
      // I02 & K02: When the in-flight turn from the current stop generation confirms stop (ok=true, live_running!==true),
      // release ONLY 'stopping' leases if NO external job is still awaiting stop confirmation!
      const ejLateState = inspectExternalJobState(branch);
      const stillWaitingExtLate = Boolean(
        ejLateState.active
        || ejLateState.stale
        || (baseRt.stop_wait?.job_id && !TERMINAL_JOB_STATUSES.has(baseRt.external_job?.status)),
      );
      const confirmsCurrentStop = Boolean(
        input.ok
        && input.live_running !== true
        && (branch.status === 'paused' || branch.status === 'cancelled' || workflow.status === 'paused')
        && Number(branch.epoch) <= Number(d.epoch) + 1
      );
      let releasedStopNow = false;
      if (confirmsCurrentStop) {
        if (stillWaitingExtLate) {
          if (baseRt.stop_wait && typeof baseRt.stop_wait === 'object') {
            baseRt.stop_wait = { ...baseRt.stop_wait, llm_stop_pending: false };
          }
        } else {
          const releasedStop = await many(
            `UPDATE tuning_leases SET state='released', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND state='stopping' RETURNING server_id, die_id`,
            [d.workflow_id, d.branch_key],
            cx,
          );
          delete baseRt.stop_pending;
          delete baseRt.stop_wait;
          releasedStopNow = true;
          if (releasedStop.length) {
            const histEntry = [{
              ts: new Date().toISOString(),
              action: 'release_after_stop_confirmed',
              branch_key: d.branch_key,
              server: releasedStop[0].server_id,
              dies: releasedStop.map(l => l.die_id),
              note: `网关已确认停机，正式归还 ${releasedStop.length} 张停止确认中共享卡位`,
            }];
            await cx.query(
              `UPDATE tuning_workflows SET resource_history_json = COALESCE(resource_history_json, '[]'::jsonb) || $2::jsonb, updated_at=now() WHERE id=$1`,
              [d.workflow_id, JSON.stringify(histEntry)],
            );
          }
        }
      }
      // F01 & I08: Account for real incurred tokens ONCE without unpausing, and persist usage_unconfirmed durably in runtime_context_json + last_summary!
      const incurredTokens = Number(input.tokens_delta || 0);
      const hasUnconfirmed = Boolean(baseRt.usage_unconfirmed);
      const lateNoteSuffix = hasUnconfirmed && !String(branch.last_summary || '').includes('待核对')
        ? '｜中断时原生网关未返回可靠增量用量（实际消耗待核对）'
        : '';
      const updatedBranch = await one(
        `UPDATE tuning_branches
         SET session_id=COALESCE(session_id, $2),
             session_url=COALESCE(session_url, $3),
             tokens_used=tokens_used+$4,
             current_resource_node=CASE WHEN $7 THEN NULL ELSE current_resource_node END,
             runtime_context_json=$6,
             last_summary=CASE WHEN $5 <> '' THEN left(COALESCE(last_summary, '') || $5, 1900) ELSE last_summary END,
             updated_at=now()
         WHERE id=$1 RETURNING *`,
        [branch.id, input.session_id || null, input.session_url || null, incurredTokens, lateNoteSuffix, JSON.stringify(baseRt), releasedStopNow],
        cx,
      );
      if (incurredTokens > 0) {
        await refreshGuardrailTotals(cx, d.workflow_id);
      }
      await emitTuningEvent(cx, workflow, actor.id, d.branch_key, 'dispatch_late_superseded',
        `过期/停后回执已作废 (${d.action} · epoch ${d.epoch}/${branch.epoch}${incurredTokens > 0 ? ` · 补记实际消耗 ${incurredTokens} tok` : input.usage_unconfirmed ? ' · 中断时原生网关未返回增量用量（待核对）' : ''}${input.stop_status === 'stop_confirmed' ? ' · 已确认停机并放卡' : ''}，未改动当前状态)`,
        { dispatch_id: dispatchId, dispatch_epoch: d.epoch, current_epoch: branch.epoch, ok: input.ok, tokens_delta: incurredTokens, usage_unconfirmed: Boolean(input.usage_unconfirmed), usage_unconfirmed_reason: input.usage_unconfirmed_reason || null, stop_status: input.stop_status || null });
      return { ok: true, superseded: true, quarantined: false, branch: updatedBranch };
    }

    const dispatchEpochMatch = input.ack_epoch === d.epoch;
    if (!input.ok || !dispatchEpochMatch) {
      // Check whether branch actually holds NPU leases or has an active/stale external compute job.
      // Master coordinator (role==='master', zero-card) or 0-card transient gateway failures MUST NEVER freeze into 'quarantined' ("拒绝提前放卡")!
      const heldLeases = await many(
        `SELECT id FROM tuning_leases WHERE workflow_id=$1 AND branch_key=$2 AND state IN ('active','stopping')`,
        [d.workflow_id, d.branch_key],
        cx,
      );
      const ejFailState = inspectExternalJobState(branch);
      const hasActiveHardware = heldLeases.length > 0 || ejFailState.active || ejFailState.stale;
      const skipQuarantine = !hasActiveHardware
        && !isStopAction
        && dispatchEpochMatch
        && (branch.role === 'master' || input.transient_gateway_error === true);

      if (skipQuarantine) {
        const failReason = `派发临时失败 (${d.action}): ${input.error || 'unknown error'}（${branch.role === 'master' ? '主控协调分支未占卡' : '未占卡且为网关瞬态异常'}，未触发故障隔离，保持就绪）`;
        await cx.query(
          `UPDATE tuning_dispatches SET status='failed', ack_epoch=$2, result_json=$3, updated_at=now() WHERE id=$1`,
          [dispatchId, input.ack_epoch, JSON.stringify({ ...input, quarantined: false, reason: failReason })],
        );
        const openWaitsOnFail = Number((await one(
          `SELECT count(*)::int AS cnt FROM tuning_waits WHERE workflow_id=$1 AND from_branch=$2 AND status='open'`,
          [d.workflow_id, d.branch_key],
          cx,
        ))?.cnt || 0);
        const keepStatus = branch.status === 'running' ? (openWaitsOnFail > 0 ? 'waiting_answer' : 'idle') : branch.status;
        const keptBranch = await one(
          `UPDATE tuning_branches SET status=$2, updated_at=now() WHERE id=$1 RETURNING *`,
          [branch.id, keepStatus],
          cx,
        );
        await emitTuningEvent(cx, workflow, actor.id, d.branch_key, 'dispatch_transient_failed', failReason, {
          dispatch_id: dispatchId,
          ack_epoch: input.ack_epoch,
          dispatch_epoch: d.epoch,
          error: input.error || 'unknown error',
          transient_gateway_error: Boolean(input.transient_gateway_error),
          quarantined: false,
        });
        return { ok: false, quarantined: false, branch: keptBranch };
      }

      // Genuine current-epoch failure with hardware/stop/epoch risk: NEVER release leases — quarantine current branch & freeze active/stopping leases!
      const reason = !input.ok
        ? `执行回执失败 (${d.action}): ${input.error || 'unknown error'} — 拒绝提前放卡，转入 quarantined`
        : `回执代次失配 (ack_epoch=${input.ack_epoch}, dispatch_epoch=${d.epoch}) — 拒绝提前放卡，转入 quarantined`;
      await cx.query(
        `UPDATE tuning_dispatches SET status='failed', ack_epoch=$2, result_json=$3, updated_at=now() WHERE id=$1`,
        [dispatchId, input.ack_epoch, JSON.stringify({ ...input, quarantined: true, reason })],
      );
      const frozenSteps = freezeRunningSteps(branch.step_flow_json, reason);
      const qBranch = await one(
        `UPDATE tuning_branches SET status='quarantined', quarantine_reason=$2, step_flow_json=$4, runtime_context_json=$5, last_summary=$3, updated_at=now() WHERE id=$1 RETURNING *`,
        [branch.id, reason, reason, JSON.stringify(frozenSteps), JSON.stringify(baseRt)],
        cx,
      );
      await cx.query(
        `UPDATE tuning_leases SET state='quarantined', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND state IN ('active','stopping')`,
        [d.workflow_id, d.branch_key],
      );
      await emitTuningEvent(cx, workflow, actor.id, d.branch_key, 'dispatch_quarantined', reason, { dispatch_id: dispatchId, ack_epoch: input.ack_epoch, dispatch_epoch: d.epoch });
      return { ok: false, quarantined: true, branch: qBranch };
    }

    await cx.query(
      `UPDATE tuning_dispatches SET status='acked', ack_epoch=$2, result_json=$3, updated_at=now() WHERE id=$1`,
      [dispatchId, input.ack_epoch, JSON.stringify(input)],
    );
    // I02 & K02: When stop action confirms stopped (ok=true, live_running!==true), release 'stopping' leases ONLY if no external job is still awaiting exit confirmation!
    let clearNodeOnStopAck = false;
    if (isStopAction && input.live_running !== true) {
      const ejStopState = inspectExternalJobState(branch);
      const waitingExtStop = Boolean(
        ejStopState.active
        || ejStopState.stale
        || (baseRt.stop_wait?.job_id && !TERMINAL_JOB_STATUSES.has(baseRt.external_job?.status)),
      );
      if (waitingExtStop) {
        if (baseRt.stop_wait && typeof baseRt.stop_wait === 'object') {
          baseRt.stop_wait = { ...baseRt.stop_wait, llm_stop_pending: false };
        }
      } else {
        const releasedStop = await many(
          `UPDATE tuning_leases SET state='released', updated_at=now() WHERE workflow_id=$1 AND branch_key=$2 AND state='stopping' RETURNING server_id, die_id`,
          [d.workflow_id, d.branch_key],
          cx,
        );
        delete baseRt.stop_pending;
        delete baseRt.stop_wait;
        clearNodeOnStopAck = true;
        if (releasedStop.length) {
          const histEntry = [{
            ts: new Date().toISOString(),
            action: 'release_after_stop_confirmed',
            branch_key: d.branch_key,
            server: releasedStop[0].server_id,
            dies: releasedStop.map(l => l.die_id),
            note: `停机指令已获网关确认，正式归还 ${releasedStop.length} 张停止确认中共享卡位`,
          }];
          await cx.query(
            `UPDATE tuning_workflows SET resource_history_json = COALESCE(resource_history_json, '[]'::jsonb) || $2::jsonb, updated_at=now() WHERE id=$1`,
            [d.workflow_id, JSON.stringify(histEntry)],
          );
        }
      }
    }
    // M13: Defense-in-depth — NEVER clear waiting_answer to idle while open waits still exist on this branch!
    const openWaitsOnAck = Number((await one(
      `SELECT count(*)::int AS cnt FROM tuning_waits WHERE workflow_id=$1 AND from_branch=$2 AND status='open'`,
      [d.workflow_id, d.branch_key],
      cx,
    ))?.cnt || 0);
    // Honest runtime status:
    // - If runner reports waiting_input, transition to waiting_answer
    // - If an active/idle branch started an async turn (AGY/Codex live_running===true) with no open waits, show 'running'
    // - If a running branch confirms no active turn (live_running!==true), transition cleanly to 'waiting_answer' or 'idle'
    const nextBranchStatus =
      input.waiting_input === true
        ? 'waiting_answer'
        : (!isStopAction && input.ok === true && input.live_running === true && openWaitsOnAck === 0 && ['idle', 'running'].includes(branch.status))
          ? 'running'
          : branch.status === 'running' && input.live_running !== true
            ? (openWaitsOnAck > 0 ? 'waiting_answer' : 'idle')
            : branch.status;
    // I08 & J08: On stop-action ack (e.g. pause_branch), NEVER overwrite an existing paused/unconfirmed-usage summary with a generic binding string!
    // Whenever persistent usage_unconfirmed is active, ALWAYS preserve the '待核对' reminder in last_summary;
    // whenever a new summary arrives, bind inline summary_meta so old structured_summary never masks fresh session text!
    let nextSummary = isStopAction ? null : (input.summary || null);
    if (baseRt.usage_unconfirmed) {
      const baseText = nextSummary || String(branch.last_summary || '');
      if (!baseText.includes('待核对')) {
        nextSummary = `${baseText}${baseText ? '｜' : ''}中断时原生网关未返回可靠增量用量（实际消耗待核对）`.slice(0, 1900);
      }
    }
    if (Array.isArray(input.delivered_warning_ids) && input.delivered_warning_ids.length) {
      const prevDeliv = Array.isArray(baseRt.delivered_warning_ids) ? baseRt.delivered_warning_ids.map(String) : [];
      const mergedDeliv = [...new Set([...prevDeliv, ...input.delivered_warning_ids.map(String)])].slice(-80);
      baseRt.delivered_warning_ids = mergedDeliv;
      baseRt.last_delivered_warning_ids = input.delivered_warning_ids.slice(0, 20);
      baseRt.last_delivered_warnings_at = new Date().toISOString();
    }
    // AR12: Track rules_version_delivered vs rules_version_applied honestly!
    const ackRulesVer = Number(input.delivered_rules_version || d.payload_json?.extra?.rules_version || 0);
    if (ackRulesVer > 0) {
      baseRt.rules_version_delivered = Math.max(Number(baseRt.rules_version_delivered || 0), ackRulesVer);
      if (input.ok === true && input.model_turn_executed === true) {
        baseRt.rules_version_applied = Math.max(Number(baseRt.rules_version_applied || 0), ackRulesVer);
        baseRt.rules_version_applied_at = new Date().toISOString();
      }
    }
    // AR09: Clear transient 'preparing' dispatch_state once an execution ack arrives
    if (baseRt.dispatch_state === 'preparing') {
      baseRt.dispatch_state = input.model_turn_executed ? 'executed' : (input.ok ? 'bound' : 'failed');
    }
    // AR02: Only advance Watchdog #3 consecutive_no_progress_pulses when a silence-guard wakeup ACTUALLY executed a model turn!
    const pulseStageAck = Number(d.payload_json?.extra?.silence_pulse_stage || 0);
    if (pulseStageAck > 0 && (branch.role === 'master' || branch.branch_key === 'lead')) {
      if (input.ok === true && input.model_turn_executed === true) {
        baseRt.consecutive_no_progress_pulses = Math.max(Number(baseRt.consecutive_no_progress_pulses || 0), pulseStageAck);
        baseRt.last_executed_silence_pulse_dispatch_id = dispatchId;
        baseRt.last_executed_silence_pulse_at = new Date().toISOString();
      }
      if (baseRt.pending_silence_pulse && String(baseRt.pending_silence_pulse.dispatch_id || '') === String(dispatchId)) {
        delete baseRt.pending_silence_pulse;
      }
    }
    // AR05: When DSH reports waiting_input (input-required) with no open wait record, create a real actionable tuning_waits row + notify!
    if (input.waiting_input === true && openWaitsOnAck === 0) {
      const waitTarget = (branch.role === 'master' || branch.branch_key === 'lead' || workflow.objective_json?.workflow_mode === 'dual_audit') ? 'human' : 'lead';
      const inputQ = [
        `会话 (${input.session_id || branch.session_id || d.branch_key}) 返回「等待输入 (input-required)」，需要明确答复后才可继续执行：`,
        String(input.summary || '请查看原生会话上下文并给出下一步确认指示。').slice(0, 600),
        ...(input.session_url || branch.session_url ? [`原生会话入口：${input.session_url || branch.session_url}`] : []),
      ].join('\n');
      const createdInputWait = await one(
        `INSERT INTO tuning_waits(workflow_id, from_branch, to_branch, kind, metadata_json, question, created_by)
         VALUES($1, $2, $3, 'session_input_required', $4, $5, $6) RETURNING *`,
        [
          d.workflow_id,
          d.branch_key,
          waitTarget,
          JSON.stringify({
            dispatch_id: dispatchId,
            session_id: input.session_id || branch.session_id || null,
            session_url: input.session_url || branch.session_url || null,
            ...(waitTarget === 'human' ? { escalation_target: 'human', owner_member_id: workflow.created_by } : {}),
          }),
          inputQ,
          actor.id || workflow.created_by,
        ],
        cx,
      );
      if (waitTarget === 'human') {
        await notify(cx, workflow.task_id, workflow.created_by, 'tuning_human_escalation', `tuning:hum_esc:${createdInputWait.id}`, {
          workflow_id: d.workflow_id,
          task_number: workflow.task_number,
          wait_id: createdInputWait.id,
          from_branch: d.branch_key,
          kind: 'session_input_required',
          summary: `会话 ${d.branch_key} 等待输入确认`,
          message: inputQ.slice(0, 260),
          url: `/tuning/${d.workflow_id}?tab=waits`,
        });
      } else {
        const leadRowForWait = await one(`SELECT * FROM tuning_branches WHERE workflow_id=$1 AND branch_key='lead'`, [d.workflow_id], cx);
        if (leadRowForWait && ['idle', 'running'].includes(leadRowForWait.status)) {
          await enqueueDispatch(cx, workflow, workflow.task_number, leadRowForWait, 'wakeup_branch', {
            wait_id: createdInputWait.id,
            kind: 'session_input_required',
            from_branch: d.branch_key,
            question: inputQ,
            prompt: `[AM·TASK-${workflow.task_number} · 子任务 ${d.branch_key} 会话等待输入 (wait_id="${createdInputWait.id}")]\n${inputQ}\n请主控调用 tuning_answer(workflow_id="${d.workflow_id}", wait_id="${createdInputWait.id}", answer="...") 给出明确指令唤醒该子任务。`,
            dsh_prompt: `[AM·TASK-${workflow.task_number} · 子任务 ${d.branch_key} 会话等待输入 (wait_id="${createdInputWait.id}")]\n${inputQ}\n请主控调用 tuning_answer(workflow_id="${d.workflow_id}", wait_id="${createdInputWait.id}", answer="...") 给出明确指令唤醒该子任务。`,
            dedupe_suffix: createdInputWait.id,
          });
        }
      }
    }
    if (workflow.objective_json?.workflow_mode === 'dual_audit' && input.raw_output && String(input.raw_output).trim()) {
      baseRt.last_full_reply = clipDualRelayText(String(input.raw_output));
    }
    if (input.model_fallback_note) {
      baseRt.model_fallback_note = input.model_fallback_note;
      baseRt.model_fallback_at = new Date().toISOString();
    } else if (input.ok && !isStopAction && input.model_turn_executed === true) {
      delete baseRt.model_fallback_note;
      delete baseRt.model_fallback_at;
    }
    let substantiveLeadReplyForCp = '';
    if (nextSummary) {
      const ackNowIso = new Date().toISOString();
      baseRt.summary_meta = {
        text: nextSummary,
        source: String(d.action || 'dispatch'),
        id: String(dispatchId),
        objective_version: Number(workflow.objective_version),
        branch_epoch: Number(branch.epoch),
        stage: String(workflow.stage || ''),
        at: ackNowIso,
      };
      const rawReplyCandidate = String(input.raw_output || input.summary || '').trim();
      const isGenericBindNotice = (d.action === 'spawn_session' && input.model_turn_executed !== true)
        || /^(\[?(?:DSH|AGY|Codex)\]?\s*(?:交接包已就绪|会话已就绪)|已(?:通过\s+(?:AGY|Codex|DSH)\s+会话|绑定\s+(?:AGY|Codex|DSH)\s+会话|中止\s+(?:AGY|Codex|DSH)))/i.test(rawReplyCandidate)
        || rawReplyCandidate.includes('占位引用');
      if (rawReplyCandidate && (!isGenericBindNotice || !baseRt.last_full_reply)) {
        Object.assign(baseRt, appendBranchReplyHistory(baseRt, {
          text: rawReplyCandidate,
          source: String(d.action || 'dispatch'),
          at: ackNowIso,
          tokens_delta: input.tokens_delta || 0,
        }));
      }
      if (branch.role === 'master' && !isGenericBindNotice && rawReplyCandidate.length >= 100) {
        const cpHash = createHash('sha256').update(rawReplyCandidate).digest('hex').slice(0, 16);
        if (baseRt.last_cp_hash !== cpHash) {
          baseRt.last_cp_hash = cpHash;
          baseRt.last_cp_at = ackNowIso;
          substantiveLeadReplyForCp = rawReplyCandidate;
        }
      }
    }
    const updatedBranch = await one(
      `UPDATE tuning_branches
       SET status=$6,
           session_id=COALESCE($2, session_id),
           session_url=COALESCE($3, session_url),
           last_summary=COALESCE($4, last_summary),
           tokens_used=tokens_used+COALESCE($5, 0),
           runtime_context_json=$7,
           current_resource_node=CASE WHEN $8 THEN NULL ELSE current_resource_node END,
           updated_at=now()
       WHERE id=$1 RETURNING *`,
      [branch.id, input.session_id || null, input.session_url || null, nextSummary, input.tokens_delta || 0, nextBranchStatus, JSON.stringify(baseRt), clearNodeOnStopAck],
      cx,
    );
    if (input.tokens_delta && input.tokens_delta > 0) {
      await refreshGuardrailTotals(cx, d.workflow_id);
    }
    // M01 & M02: Record closeout execution receipt on closeout_json when dispatch still matches active closeout binding!
    if (d.payload_json?.extra?.closeout_mode === true) {
      const curCoAck = workflow.closeout_json && typeof workflow.closeout_json === 'object' ? workflow.closeout_json : {};
      const dispCandAck = d.payload_json?.extra?.candidate_experiment_id ? String(d.payload_json.extra.candidate_experiment_id) : '';
      const stillMatchesCo = Number(curCoAck.objective_version) === Number(workflow.objective_version)
        && (!dispCandAck || String(curCoAck.candidate_experiment_id || '') === dispCandAck)
        && curCoAck.status !== 'invalidated';
      if (stillMatchesCo) {
        const nextCoAck = {
          ...curCoAck,
          last_dispatch_receipt: {
            dispatch_id: dispatchId,
            branch_key: d.branch_key,
            harness: branch.harness || 'dsh',
            candidate_experiment_id: dispCandAck || null,
            attempt: Number(d.payload_json?.extra?.closeout_attempt || 1),
            model_turn_executed: input.model_turn_executed === true,
            tokens_delta: Number(input.tokens_delta || 0),
            session_id: updatedBranch.session_id || null,
            summary: String(input.summary || '').slice(0, 400),
            acked_at: new Date().toISOString(),
          },
        };
        await cx.query(`UPDATE tuning_workflows SET closeout_json=$2, updated_at=now() WHERE id=$1`, [d.workflow_id, JSON.stringify(nextCoAck)]);
      }
    }
    await emitTuningEvent(cx, workflow, actor.id, d.branch_key, 'dispatch_acked', `已确认执行 ${d.action} (${d.branch_key} · ${(branch.harness || 'dsh').toUpperCase()}${input.usage_unconfirmed ? ' · 用量待核对' : ''})`, {
      dispatch_id: dispatchId,
      harness: branch.harness || 'dsh',
      session_id: updatedBranch.session_id,
      session_url: updatedBranch.session_url,
      tokens_delta: input.tokens_delta || 0,
      model_turn_executed: input.model_turn_executed === true,
      usage_unconfirmed: Boolean(input.usage_unconfirmed),
      stop_status: input.stop_status || null,
      ...(input.model_fallback_note ? { model_fallback_note: input.model_fallback_note } : {}),
      ...(Array.isArray(input.delivered_warning_ids) && input.delivered_warning_ids.length ? { delivered_warning_ids: input.delivered_warning_ids } : {}),
    });
    if (input.model_fallback_note) {
      await emitTuningEvent(cx, workflow, actor.id, d.branch_key, 'model_config_fallback',
        `⚠️ 模型/思考强度配置未命中，已回退目标实例默认配置（${d.branch_key}）：${input.model_fallback_note}`,
        { dispatch_id: dispatchId, harness: branch.harness || 'dsh', requested_model: branch.llm_model || null, requested_effort: branch.reasoning_effort || null, fallback_note: input.model_fallback_note });
    }
    if (substantiveLeadReplyForCp) {
      await syncTuningCheckpointToTaskTx(cx, workflow, {
        memberId: updatedBranch.assignee_member_id || workflow.created_by || actor.id,
        branchKey: 'lead',
        stage: `主控阶段汇报 · lead (${String(updatedBranch.harness || 'dsh').toUpperCase()})`,
        kind: 'progress',
        reportedState: 'working',
        summary: substantiveLeadReplyForCp,
        source: 'mcp',
        collaboration: `主控 ${String(updatedBranch.harness || 'dsh').toUpperCase()} 自动同步`,
      });
    }

    // Autonomous A2A Rectification Capture (A13 Q14 strict semantics + multi-finding support!)
    const postA2APushes = [];
    if (workflow.status === 'running' && !isStopAction) {
      const fullExecText = String(input.raw_output || input.summary || '');
      const parsedRect = input.rectification_report && typeof input.rectification_report === 'object'
        ? input.rectification_report
        : extractStructuredBlock(fullExecText, 'am-rectification');
      const isChallengeTurn = Boolean(d.payload_json?.extra?.a2a_oversight_challenge === true);
      const isLeadArbitratedTurn = Boolean(d.payload_json?.extra?.a2a_lead_arbitrated_rectification === true);
      const deferStatuses = new Set(['received', 'planned', 'pending', 'deferred', 'not_started']);
      const deferRegex = /(还没开始|尚未开始|稍后再|稍后处理|稍后核查|计划中|暂未验证|暂未开始|先记下|收到[，,。！!]?后面|已收到[，,。！!]?$)/i;

      const rectEntries = [];
      const forwardEntries = [];
      const classifyRectItem = (rItem, fallbackFid = '', fallbackResp = '') => {
        if (!rItem || typeof rItem !== 'object') return;
        const stStr = String(rItem.status || 'rectified').trim().toLowerCase();
        const actStr = String(rItem.action || '').trim().toLowerCase();
        const fid = String(rItem.finding_id || fallbackFid || '').trim();
        const delegateTarget = String(rItem.delegate_to_branch || rItem.forward_to_branch || '').trim();
        const inst = String(rItem.instruction || rItem.response || '').trim();
        const txt = String(rItem.response || fallbackResp || '').trim();
        const isLeadForward = updatedBranch.role === 'master'
          && fid
          && delegateTarget
          && delegateTarget !== 'lead'
          && (actStr === 'delegate_branch' || actStr === 'forward_to_branch' || Boolean(rItem.instruction && delegateTarget));
        if (isLeadForward && inst.length >= 4) {
          forwardEntries.push({
            finding_id: fid,
            target_branch: delegateTarget,
            instruction: inst,
            reason: txt,
          });
          return;
        }
        if (fid && !deferStatuses.has(stStr) && txt.length >= 6) {
          rectEntries.push({ finding_id: fid, response: txt, evidence_ref: String(rItem.evidence_ref || '').trim() });
        } else if (fid && deferStatuses.has(stStr)) {
          return { deferred: true, finding_id: fid, status: stStr };
        }
      };

      if (parsedRect && Array.isArray(parsedRect.rectifications) && parsedRect.rectifications.length) {
        for (const rItem of parsedRect.rectifications.slice(0, 6)) {
          classifyRectItem(rItem);
        }
      } else if (parsedRect) {
        const resCls = classifyRectItem(parsedRect, d.payload_json?.extra?.finding_id || '', input.summary || '');
        if (resCls?.deferred) {
          await emitTuningEvent(cx, workflow, actor.id, updatedBranch.branch_key, 'oversight_challenge_deferred_reply',
            `执行 Agent (${updatedBranch.branch_key}) 回复状态为「${resCls.status}」（尚未完成实质整改），保持发现为原状态、暂不触发复核`,
            { finding_id: resCls.finding_id, dispatch_id: dispatchId, status: resCls.status });
        }
      } else if (isChallengeTurn && input.model_turn_executed === true) {
        const fallbackFids = Array.isArray(d.payload_json?.extra?.finding_ids) && d.payload_json.extra.finding_ids.length
          ? d.payload_json.extra.finding_ids.map(String).filter(Boolean)
          : (d.payload_json?.extra?.finding_id ? [String(d.payload_json.extra.finding_id)] : []);
        const trimmedExec = fullExecText.trim();
        const looksDeferred = trimmedExec.length < 20 || deferRegex.test(trimmedExec);
        if (fallbackFids.length && looksDeferred) {
          await emitTuningEvent(cx, workflow, actor.id, updatedBranch.branch_key, 'oversight_challenge_deferred_reply',
            `执行 Agent (${updatedBranch.branch_key}) 回复未包含实质整改/证据块（疑似仅确认收到或待核查），保持发现原状态、不误触发复核`,
            { finding_ids: fallbackFids, dispatch_id: dispatchId, snippet: trimmedExec.slice(0, 160) });
        } else if (fallbackFids.length) {
          for (const fid of fallbackFids) {
            rectEntries.push({ finding_id: fid, response: String(input.summary || trimmedExec).trim(), evidence_ref: '' });
          }
        }
      }

      // Autonomous Lead Arbitration Forwarding: `lead` reviewed overseer's challenge and explicitly delegated rectification to a subtask (including delegated colleague branches!)
      for (const fe of forwardEntries) {
        const fTarget = await one(
          `SELECT * FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2 FOR UPDATE`,
          [fe.finding_id, workflow.id],
          cx,
        );
        if (!fTarget || !['open', 'acknowledged'].includes(fTarget.status)) continue;
        try {
          const leadActorId = workflow.created_by || actor.id;
          const fwd = await forwardArbitratedFindingToBranchTx(cx, workflow, leadActorId, fTarget, fe.target_branch, fe.instruction, fe.reason, { autonomous: true });
          if (fwd.pushItem) postA2APushes.push(fwd.pushItem);
        } catch (fwdErr) {
          await emitTuningEvent(cx, workflow, actor.id, 'lead', 'oversight_lead_forward_blocked',
            `主控 lead 尝试转发监管发现「${fTarget.title}」至分支「${fe.target_branch}」失败：${fwdErr instanceof Error ? fwdErr.message : String(fwdErr)}`,
            { finding_id: fTarget.id, target_branch: fe.target_branch, dispatch_id: dispatchId });
        }
      }

      for (const re of rectEntries) {
        const fTarget = await one(
          `SELECT * FROM tuning_oversight_findings WHERE id=$1 AND workflow_id=$2 FOR UPDATE`,
          [re.finding_id, workflow.id],
          cx,
        );
        if (!fTarget || !['open', 'acknowledged'].includes(fTarget.status)) continue;
        const rectText = re.response.slice(0, 900);
        const rectEv = re.evidence_ref.slice(0, 200);
        const responderId = updatedBranch.assignee_member_id || workflow.created_by || actor.id;
        const priorLeadPrefix = isLeadArbitratedTurn && String(fTarget.lead_response || '').startsWith('[主控 lead 裁决转发')
          ? `${String(fTarget.lead_response).slice(0, 320)} ｜ `
          : '';
        const fullResp = `${priorLeadPrefix}[Agent 自主整改 · ${updatedBranch.branch_key}${updatedBranch.assignee_member_id ? ` (@${updatedBranch.assignee_member_id})` : ''}] ${rectText}${rectEv ? `（证据：${rectEv}）` : ''}`.slice(0, 1200);
        const fAcked = await one(
          `UPDATE tuning_oversight_findings
           SET status='acknowledged', lead_response=$2, responded_by=$3, responded_at=now(), updated_at=now()
           WHERE id=$1 RETURNING *`,
          [fTarget.id, fullResp, responderId],
          cx,
        );
        await emitTuningEvent(cx, workflow, responderId, updatedBranch.branch_key, 'oversight_finding_responded',
          `🤖 执行 Agent (${updatedBranch.branch_key}) 已自主整改并回应监管发现「${fTarget.title}」，自动唤起监管 Agent 复核${isLeadArbitratedTurn ? '并同步主控 lead' : ''}`,
          { finding_id: fTarget.id, dispatch_id: dispatchId, autonomous: true, lead_arbitrated: isLeadArbitratedTurn });

        // 3-Party Sync Back to Master Coordinator (`lead`) at 0 extra LLM tokens:
        // Whenever a non-master subtask completes a Lead-arbitrated rectification, append compact summary into `lead`'s `lead_sync_notes`
        // so `lead` sees the exact outcome on its next turn without drift!
        if (updatedBranch.role !== 'master' && isLeadArbitratedTurn) {
          const leadSyncRow = await one(`SELECT id, runtime_context_json FROM tuning_branches WHERE workflow_id=$1 AND branch_key='lead' FOR UPDATE`, [workflow.id], cx);
          if (leadSyncRow) {
            const lRt = (leadSyncRow.runtime_context_json && typeof leadSyncRow.runtime_context_json === 'object') ? { ...leadSyncRow.runtime_context_json } : {};
            const prevNotes = Array.isArray(lRt.lead_sync_notes) ? lRt.lead_sync_notes : [];
            lRt.lead_sync_notes = [
              ...prevNotes.slice(-5),
              {
                at: new Date().toISOString(),
                finding_id: fTarget.id,
                finding_title: fTarget.title,
                branch_key: updatedBranch.branch_key,
                by_member_id: responderId,
                summary: rectText.slice(0, 260),
                evidence_ref: rectEv,
              },
            ];
            await cx.query(`UPDATE tuning_branches SET runtime_context_json=$2, updated_at=now() WHERE id=$1`, [leadSyncRow.id, JSON.stringify(lRt)]);
          }
          if (workflow.created_by && workflow.created_by !== responderId) {
            await notify(cx, workflow.task_id, workflow.created_by, 'tuning_lead_arbitration_done', `tuning:leadarb_done:${fTarget.id}:${dispatchId.slice(0, 8)}`, {
              workflow_id: workflow.id,
              task_number: workflow.task_number,
              finding_id: fTarget.id,
              branch_key: updatedBranch.branch_key,
              by_member_id: responderId,
              message: `分支「${updatedBranch.branch_key}」(@${responderId}) 已完成主控裁决转发的整改「${fTarget.title}」，结果已同步主控并自动唤起监管复核`,
              url: `/tuning/${workflow.id}?tab=oversight`,
            });
          }
        }

        const revPushes = await maybeTriggerAutoOversightTx(cx, workflow, responderId, {
          onlyOverseerId: fTarget.overseer_id,
          focus: 'verification_recheck',
          triggerKind: 'verification_recheck',
          triggerKey: `reverify_a2a:${fTarget.id}:${dispatchId.slice(0, 8)}`,
          branchKey: updatedBranch.branch_key,
          reverifyFinding: fAcked,
          bypassCooldown: true,
        });
        postA2APushes.push(...revPushes);
      }

      if (rectEntries.length === 0 && forwardEntries.length === 0 && updatedBranch.branch_key === 'lead' && input.model_turn_executed === true && !isChallengeTurn) {
        const planPushes = await maybeTriggerAutoOversightTx(cx, workflow, actor.id, {
          focus: 'plan_critique',
          triggerKind: 'lead_plan_ready',
          triggerKey: `lead_plan_v${workflow.objective_version}`,
          branchKey: 'lead',
          customNote: `主控 lead 已完成目标 v${workflow.objective_version} 的规划输出，请审视方案合理性与分支分工`,
        });
        postA2APushes.push(...planPushes);
      }

      // Dual-Core Adversarial Audit: immediately auto-relay when synchronous DSH turn finishes on dev or audit!
      if (
        workflow.objective_json?.workflow_mode === 'dual_audit'
        && workflow.objective_json?.dual_loop?.enabled === true
        && input.ok === true
        && input.model_turn_executed === true
        && !input.live_running
        && !input.waiting_input
        && (updatedBranch.branch_key === 'dev' || updatedBranch.branch_key === 'audit')
      ) {
        const loopSt = String(workflow.objective_json.dual_loop.state || '');
        const relayDir = (updatedBranch.branch_key === 'dev' && loopSt === 'waiting_dev')
          ? 'dev_to_audit'
          : ((updatedBranch.branch_key === 'audit' && loopSt === 'waiting_audit') ? 'audit_to_dev' : null);
        const relayText = String(input.raw_output || updatedBranch.runtime_context_json?.last_full_reply || input.summary || '').trim();
        if (relayDir && relayText) {
          const rOut = await relayDualAuditTurnTx(cx, workflow.id, actor.id, {
            direction: relayDir,
            sourceText: relayText,
            forceSend: false,
            triggerSource: 'sync_ack',
          });
          if (rOut?.pushItem) postA2APushes.push(rOut.pushItem);
        }
      }
    }

    return {
      ok: true,
      quarantined: false,
      branch: updatedBranch,
      ...(postA2APushes.length ? { __postA2APushes: postA2APushes } : {}),
    };
  });
  if (txRes && Array.isArray(txRes.__postA2APushes)) {
    const pushItems = txRes.__postA2APushes;
    delete txRes.__postA2APushes;
    txRes.auto_a2a_dispatches = pushItems.map(p => ({ dispatch_id: p.dispatch?.id, branch_key: p.dispatch?.branch_key }));
    await drainA2ADispatchPushes(actor, pushItems);
  }
  return txRes;
}

/**
 * Live Runtime Heartbeat Reconciliation from CodexWeb / DSH / Codex / AGY.
 * Keeps AgentMesh's branch status 100% honest:
 * - Only shows `running` while CodexWeb/DSH or the runner is genuinely executing a turn;
 * - Automatically flips idle sessions from `running` -> `idle` (待命);
 * - Automatically lights up `idle`/`paused` sessions to `running` if user runs a live turn directly inside CodexWeb!
 */
export async function runnerSyncRuntimeState(actor, rawInput) {
  await ensureTuningSchema();
  const input = z.object({
    active_session_ids: z.array(z.string().max(160)).max(200).default([]),
    waiting_session_ids: z.array(z.string().max(160)).max(200).default([]),
    active_branch_refs: z.array(z.string().max(160)).max(200).default([]),
    branch_activity: z.record(z.string(), z.object({
      stage_hint: z.string().max(120).optional(),
      snippet: z.string().max(260).optional(),
      loop_round: z.number().int().min(1).max(999).optional(),
    })).optional(),
  }).parse(rawInput || {});

  const activeSessions = new Set(input.active_session_ids);
  const waitingSessions = new Set(input.waiting_session_ids);
  const activeRefs = new Set(input.active_branch_refs);
  const activityByRef = input.branch_activity || {};

  return transaction(async cx => {
    const branches = await many(
      `SELECT b.id, b.workflow_id, b.branch_key, b.status, b.epoch, b.session_id, b.runtime_context_json, b.updated_at, w.status AS workflow_status, w.objective_version AS workflow_objective_version
       FROM tuning_branches b
       JOIN tuning_workflows w ON w.id = b.workflow_id
       WHERE b.status IN ('running', 'idle', 'paused', 'waiting_answer')`,
      [],
      cx,
    );
    const openWaitsRows = await many(
      `SELECT DISTINCT workflow_id || ':' || from_branch AS ref FROM tuning_waits WHERE status='open'`,
      [],
      cx,
    );
    const hasOpenWaits = new Set(openWaitsRows.map(r => r.ref));
    const inFlightRows = await many(
      `SELECT DISTINCT workflow_id || ':' || branch_key AS ref
       FROM tuning_dispatches
       WHERE status IN ('pending', 'claimed')
         AND action IN ('dsh_turn', 'handoff_resume')
         AND updated_at > now() - interval '3 minutes'`,
      [],
      cx,
    );
    const inFlight = new Set(inFlightRows.map(r => r.ref));

    const flippedToIdle = [];
    const flippedToRunning = [];
    const flippedToWaiting = [];
    for (const b of branches) {
      const ref = `${b.workflow_id}:${b.branch_key}`;
      if (b.workflow_status === 'paused' || b.status === 'paused') continue;
      const isWaiting = Boolean(b.session_id && waitingSessions.has(b.session_id)) || hasOpenWaits.has(ref);
      const isLive = (b.session_id && activeSessions.has(b.session_id)) || activeRefs.has(ref) || inFlight.has(ref);
      if (isWaiting && b.status !== 'waiting_answer') {
        await cx.query(`UPDATE tuning_branches SET status='waiting_answer', updated_at=now() WHERE id=$1`, [b.id]);
        flippedToWaiting.push(ref);
      } else if (b.status === 'running' && !isLive && !isWaiting) {
        const ageMs = Date.now() - new Date(b.updated_at).getTime();
        if (ageMs > 8000) {
          await cx.query(`UPDATE tuning_branches SET status='idle', updated_at=now() WHERE id=$1`, [b.id]);
          flippedToIdle.push(ref);
        }
      } else if ((b.status === 'idle' || b.status === 'waiting_answer') && !isWaiting && b.session_id && activeSessions.has(b.session_id)) {
        await cx.query(`UPDATE tuning_branches SET status='running', updated_at=now() WHERE id=$1`, [b.id]);
        flippedToRunning.push(ref);
      }
      const act = activityByRef[ref] || (b.session_id ? activityByRef[b.session_id] : null);
      if (act && (act.stage_hint || act.snippet || act.loop_round)) {
        const nextRt = {
          ...(b.runtime_context_json || {}),
          ...(act.stage_hint ? { live_stage_hint: act.stage_hint } : {}),
          ...(act.snippet ? { live_activity: act.snippet } : {}),
          ...(act.loop_round ? { live_loop_round: act.loop_round, live_objective_version: Number(b.workflow_objective_version || 1), live_epoch: Number(b.epoch || 1) } : {}),
          live_activity_at: new Date().toISOString(),
        };
        await cx.query(`UPDATE tuning_branches SET runtime_context_json=$2, updated_at=now() WHERE id=$1`, [b.id, JSON.stringify(nextRt)]);
      }
    }
    return { ok: true, flipped_to_idle: flippedToIdle, flipped_to_running: flippedToRunning, flipped_to_waiting: flippedToWaiting };
  });
}

export async function getCodexWebProjection(actor, { harness = null, agentId = null } = {}) {
  await ensureTuningSchema();
  const visibleWfIds = await listVisibleWorkflowIdsForActor(db, actor);
  const baseWeb = (process.env.HUB_WEB_URL || (hasBuiltinDevCodexWeb ? 'http://172.16.111.100:18898' : '')).replace(/\/+$/, '');
  if (visibleWfIds && visibleWfIds.size === 0) {
    return { agentmesh_web_url: baseWeb, workflows: [] };
  }
  const whereParts = [];
  const params = [];
  if (agentId) {
    params.push(agentId);
    whereParts.push(`w.target_agent_id=$${params.length}`);
  }
  if (visibleWfIds) {
    params.push([...visibleWfIds]);
    whereParts.push(`w.id = ANY($${params.length}::uuid[])`);
  }
  const rows = await many(
    `SELECT w.id, w.task_id, w.created_by, t.number AS task_number, w.title, w.model_name, w.framework_name,
            w.status, w.stage, w.objective_version, w.objective_json, w.current_best_json,
            w.guardrail_config, w.guardrail_state, w.target_agent_id, w.target_agent_name, w.target_agent_kind,
            w.candidate_resources_json, w.updated_at
     FROM tuning_workflows w
     JOIN tasks t ON t.id = w.task_id
     ${whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : ''}
     ORDER BY w.updated_at DESC LIMIT 20`,
    params,
  );
  const branches = rows.length
    ? await many(
        `SELECT * FROM tuning_branches WHERE workflow_id = ANY($1::uuid[])
         ORDER BY CASE role WHEN 'master' THEN 0 WHEN 'framework' THEN 1 WHEN 'operator' THEN 2 ELSE 3 END, branch_key`,
        [rows.map(r => r.id)],
      )
    : [];
  const ovRows = rows.length
    ? await many(
        `SELECT id, workflow_id, overseer_member_id, status, scope FROM tuning_overseers WHERE workflow_id = ANY($1::uuid[]) AND status IN ('pending_acceptance','active')`,
        [rows.map(r => r.id)],
      )
    : [];
  const allBranchesByWf = new Map();
  const byWf = new Map();
  for (const b of branches) {
    if (!allBranchesByWf.has(b.workflow_id)) allBranchesByWf.set(b.workflow_id, []);
    allBranchesByWf.get(b.workflow_id).push(b);
    const bHarness = b.harness || 'dsh';
    if (harness && bHarness !== harness) continue;
    if (!byWf.has(b.workflow_id)) byWf.set(b.workflow_id, []);
    byWf.get(b.workflow_id).push(b);
  }
  const ovByWf = new Map();
  for (const ov of ovRows) {
    if (!ovByWf.has(ov.workflow_id)) ovByWf.set(ov.workflow_id, []);
    ovByWf.get(ov.workflow_id).push(ov);
  }
  return {
    agentmesh_web_url: baseWeb,
    workflows: rows
      .filter(w => {
        const p = resolveWorkflowPermission(actor, w, allBranchesByWf.get(w.id) || [], ovByWf.get(w.id) || []);
        if (!p.can_view) return false;
        return !harness || (byWf.get(w.id) || []).length > 0;
      })
      .map(w => ({
        ...w,
        origin_tag: 'agentmesh',
        agentmesh_url: `${baseWeb}/tuning/${w.id}`,
        goal_evaluation: evaluateGoalMet(w.objective_json, w.current_best_json, w.objective_version),
        branches: (byWf.get(w.id) || []).map(b => {
          const ownerId = b.assignee_member_id || w.created_by;
          const canSeeSessionUrl = String(actor?.id || '') === String(ownerId || '');
          return {
          branch_key: b.branch_key,
          title: b.title,
          role: b.role,
          track: b.track,
          harness: b.harness || 'dsh',
          llm_provider: b.llm_provider || '',
          llm_model: b.llm_model || '',
          reasoning_effort: b.reasoning_effort || '',
          origin_tag: 'agentmesh',
          project_path: b.project_path,
          skill_ref: b.skill_ref,
          skills: Array.isArray(b.skills_json) && b.skills_json.length ? b.skills_json : [b.skill_ref],
          agents_preset_mode: b.agents_preset_mode || 'overlay',
          design_ready: b.design_ready,
          status: b.status,
          epoch: b.epoch,
          dies: b.dies_json || [],
          current_resource_node: b.current_resource_node || null,
          session_id: b.session_id,
          session_url: canSeeSessionUrl ? b.session_url : null,
          last_summary: b.last_summary,
          tokens_used: Number(b.tokens_used || 0),
          no_progress_rounds: b.no_progress_rounds,
          guardrail_review_pending: b.guardrail_review_pending,
          overlay_only: (b.agents_preset_mode || 'overlay') === 'overlay',
          step_flow: Array.isArray(b.step_flow_json) && b.step_flow_json.length ? b.step_flow_json : buildSkillStepFlow({ role: b.role, track: b.track, skills: b.skills_json, design_ready: b.design_ready, status: b.status }),
          handoff_count: Array.isArray(b.handoff_history_json) ? b.handoff_history_json.length : 0,
        };
        }),
      })),
  };
}

// ============================================================================
// Modular Task Templates (3 Built-in Presets + Persistent Custom AM-* Templates)
// ============================================================================
export const BUILTIN_TASK_TEMPLATES = [
  {
    id: 'preset-inference-tuning',
    name: '模型联合推理调优',
    branch_key_prefix: 'fw',
    default_branch_key: 'fw-main',
    am_project_name: AM_PROJECT_CATEGORIES.inference.name,
    project_path: AM_PROJECT_CATEGORIES.inference.path,
    description: '登录目标机器自动探测硬件拓扑、权重与推理框架栈，开展引擎参数、缓存与端到端性能联合调优并沉淀可复现交付包。',
    default_role: 'framework',
    default_track: 'track_formal',
    default_harness: 'dsh',
    design_ready: true,
    skills: ['agent-led-inference-tuner', 'inference-request-trace', 'inference-reproduction', 'megakernel-integration'],
    skill_sources: [],
    agents_md_text: AM_PROJECT_CATEGORIES.inference.defaultAgentsBody,
    is_builtin: true,
    requires_skill_import_by_default: false,
  },
  {
    id: 'preset-operator-discovery',
    name: '算子发现与快速探索',
    branch_key_prefix: 'op-fast',
    default_branch_key: 'op-fast-1',
    am_project_name: AM_PROJECT_CATEGORIES.operator.name,
    project_path: AM_PROJECT_CATEGORIES.operator.path,
    description: '针对瓶颈热点算子与融合边界开展单卡沙箱原型探索、数学等价重写与最小 Golden / micro-bench 快速验证。',
    default_role: 'operator',
    default_track: 'track_fast',
    default_harness: 'dsh',
    design_ready: true,
    skills: [],
    skill_sources: [],
    agents_md_text: AM_PROJECT_CATEGORIES.operator.defaultAgentsBody,
    is_builtin: true,
    requires_skill_import_by_default: true,
  },
  {
    id: 'preset-operator-fusion',
    name: '算子融合正式执行',
    branch_key_prefix: 'op-formal',
    default_branch_key: 'op-formal-1',
    am_project_name: AM_PROJECT_CATEGORIES.operator.name,
    project_path: AM_PROJECT_CATEGORIES.operator.path,
    description: '基于动态 Shape 契约与 DESIGN_READY 架构门禁完成融合算子 / MegaKernel 正式实现、全量精度对拍与局部签收。',
    default_role: 'operator',
    default_track: 'track_formal',
    default_harness: 'dsh',
    design_ready: false,
    skills: [],
    skill_sources: [],
    agents_md_text: AM_PROJECT_CATEGORIES.operator.defaultAgentsBody,
    is_builtin: true,
    requires_skill_import_by_default: true,
  },
];

const uploadedSkillFileSchema = z.object({
  rel: z.string().trim().min(1).max(260),
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
}).strict();

const uploadedSkillBundleSchema = z.object({
  name: z.string().trim().max(80).optional().default(''),
  files: z.array(uploadedSkillFileSchema).min(1).max(120),
}).strict();

const createTemplateSchema = z.object({
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().max(600).optional().default(''),
  default_role: z.enum(['framework', 'operator', 'verifier']).default('framework'),
  default_track: z.enum(['track_fast', 'track_formal', 'standalone_op']).default('track_fast'),
  default_harness: z.enum(['dsh', 'codex', 'agy']).default('dsh'),
  default_llm_provider: z.string().trim().max(80).optional().default(''),
  default_llm_model: z.string().trim().max(120).optional().default(''),
  default_reasoning_effort: z.string().trim().max(40).optional().default(''),
  design_ready: z.boolean().default(true),
  skills: z.array(z.string().trim().min(1).max(120)).max(20).optional().default([]),
  uploaded_skills: z.array(uploadedSkillBundleSchema).max(12).optional().default([]),
  skill_repo_sources: z.array(z.string().trim().min(2).max(500)).max(8).optional().default([]),
  agents_md_text: z.string().max(32000).optional().default(''),
  target_agent_id: z.string().trim().max(80).optional().default('managed-default'),
}).strict();

function deriveTemplateBranchPrefix(name, fallback = 'mod') {
  const ascii = String(name || '').toLowerCase().replace(/^am-/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 14);
  if (ascii && /^[a-z0-9]/.test(ascii)) return ascii;
  const h = createHash('sha256').update(String(name || '')).digest('hex').slice(0, 6);
  return `${fallback}-${h}`;
}

function serializeCustomTemplateRow(r) {
  return {
    id: r.id,
    name: r.name,
    branch_key_prefix: r.branch_key_prefix || 'mod',
    default_branch_key: `${r.branch_key_prefix || 'mod'}-1`,
    am_project_name: r.am_project_name,
    project_path: r.project_path,
    description: r.description || '',
    default_role: r.default_role || 'framework',
    default_track: r.default_track || 'track_fast',
    default_harness: r.default_harness || 'dsh',
    default_llm_provider: r.default_llm_provider || '',
    default_llm_model: r.default_llm_model || '',
    default_reasoning_effort: r.default_reasoning_effort || '',
    design_ready: Boolean(r.design_ready),
    skills: Array.isArray(r.skills_json) ? r.skills_json : [],
    skill_sources: Array.isArray(r.skill_sources_json) ? r.skill_sources_json : [],
    agents_md_text: r.agents_md_text || '',
    created_by: r.created_by,
    created_at: r.created_at,
    updated_at: r.updated_at,
    is_builtin: false,
  };
}

const configurePresetTemplateSchema = z.object({
  default_harness: z.enum(['dsh', 'codex', 'agy']).optional(),
  default_llm_provider: z.string().trim().max(80).optional(),
  default_llm_model: z.string().trim().max(120).optional(),
  default_reasoning_effort: z.string().trim().max(40).optional(),
  skills: z.array(z.string().trim().min(1).max(120)).max(20).optional().default([]),
  uploaded_skills: z.array(uploadedSkillBundleSchema).max(12).optional().default([]),
  skill_repo_sources: z.array(z.string().trim().min(2).max(500)).max(8).optional().default([]),
  agents_md_text: z.string().max(32000).optional(),
  target_agent_id: z.string().trim().max(80).optional().default(''),
  clear_skills: z.boolean().optional().default(false),
}).strict();

function mergeBuiltinTemplateWithConfig(tpl, cfgRow) {
  const configuredSkills = Array.isArray(cfgRow?.skills_json) ? cfgRow.skills_json : null;
  const skills = configuredSkills !== null ? configuredSkills : (Array.isArray(tpl.skills) ? tpl.skills : []);
  const requiresImport = Boolean(tpl.requires_skill_import_by_default && skills.length === 0);
  return {
    ...tpl,
    skills,
    skill_sources: Array.isArray(cfgRow?.skill_sources_json) ? cfgRow.skill_sources_json : (tpl.skill_sources || []),
    agents_md_text: cfgRow && cfgRow.agents_md_text ? cfgRow.agents_md_text : tpl.agents_md_text,
    default_harness: cfgRow?.default_harness || tpl.default_harness || 'dsh',
    default_llm_provider: cfgRow?.default_llm_provider || tpl.default_llm_provider || '',
    default_llm_model: cfgRow?.default_llm_model || tpl.default_llm_model || '',
    default_reasoning_effort: cfgRow?.default_reasoning_effort || tpl.default_reasoning_effort || '',
    requires_skill_import: requiresImport,
    skills_configured_by: cfgRow?.configured_by || null,
    skills_configured_at: cfgRow?.configured_at || null,
  };
}

export async function listTaskTemplates(_actor) {
  await ensureTuningSchema();
  const [rows, presetCfgRows] = await Promise.all([
    many(`SELECT * FROM tuning_task_templates ORDER BY created_at DESC`),
    many(`SELECT * FROM tuning_preset_template_configs`),
  ]);
  const cfgById = new Map(presetCfgRows.map(r => [r.preset_id, r]));
  const builtins = BUILTIN_TASK_TEMPLATES.map(t => mergeBuiltinTemplateWithConfig(t, cfgById.get(t.id) || null));
  return {
    templates: [...builtins, ...rows.map(r => ({ ...serializeCustomTemplateRow(r), requires_skill_import: false }))],
  };
}

export async function configurePresetTemplate(actor, presetId, rawInput) {
  await ensureTuningSchema();
  ensure(actor.role !== 'viewer', 'FORBIDDEN', '只读成员不能配置模板 Skills', 403);
  const preset = BUILTIN_TASK_TEMPLATES.find(t => t.id === presetId);
  ensure(preset, 'NOT_FOUND', `未找到指定的预设模板：${presetId}`, 404);
  const input = configurePresetTemplateSchema.parse(rawInput);

  if (input.clear_skills) {
    await db.query(`DELETE FROM tuning_preset_template_configs WHERE preset_id=$1`, [preset.id]);
    return {
      template: mergeBuiltinTemplateWithConfig(preset, null),
      codexweb_sync: { ok: true, mode: 'cleared' },
      imported_skills: [],
    };
  }

  const collectedSkills = [];
  const skillSources = [];
  const addSkill = (name, meta) => {
    const clean = String(name || '').trim();
    if (!clean) return;
    if (!collectedSkills.includes(clean)) collectedSkills.push(clean);
    if (meta) skillSources.push({ name: clean, ...meta, synced_at: new Date().toISOString() });
  };

  for (const up of input.uploaded_skills) {
    const persisted = await persistTemplateSkillBundle(up.name, up.files);
    addSkill(persisted.name, {
      source_type: 'uploaded',
      source_ref: `uploaded:${persisted.name}`,
      files_count: persisted.filesCount,
      bundle_sha256: persisted.bundleSha256.slice(0, 12),
    });
  }

  for (const repoRef of input.skill_repo_sources) {
    const imported = await importSkillsFromRepoOrPath(repoRef);
    for (const item of imported) {
      addSkill(item.name, {
        source_type: item.sourceType,
        source_ref: item.sourceRef,
        files_count: item.filesCount,
        bundle_sha256: item.bundleSha256.slice(0, 12),
      });
    }
  }

  for (const sk of input.skills) {
    if (!collectedSkills.includes(sk)) {
      addSkill(sk, { source_type: 'codexweb_existing', source_ref: sk });
    }
  }

  ensure(collectedSkills.length > 0, 'SKILL_REQUIRED', `请至少上传 SKILL.md / Skill 目录、填写仓库地址或选择 1 个 Skill 完成「${preset.name}」的导入`, 400);

  const agentsMdText = (typeof input.agents_md_text === 'string' && input.agents_md_text.trim())
    ? input.agents_md_text.trim()
    : preset.agents_md_text;
  const nextHarness = input.default_harness || preset.default_harness || 'dsh';
  const nextProvider = input.default_llm_provider ?? '';
  const nextModel = input.default_llm_model ?? '';
  const nextEffort = input.default_reasoning_effort ?? '';

  let codexwebSync = { ok: false, mode: 'deferred_until_codexweb_bound', project_path: preset.project_path, skills_installed: [], skills_overwritten: [] };
  try {
    codexwebSync = await provisionCustomTemplateOnCodexWeb(actor, input.target_agent_id || '', {
      amProjectName: preset.am_project_name,
      projectPath: preset.project_path,
      agentsMdText,
      requiredSkills: collectedSkills,
      overwriteAgentsMd: Boolean(input.agents_md_text && input.agents_md_text.trim()),
    });
  } catch (syncErr) {
    codexwebSync = {
      ok: false,
      mode: 'saved_in_agentmesh_sync_deferred',
      project_path: preset.project_path,
      error: syncErr instanceof Error ? syncErr.message : String(syncErr),
      skills_installed: [],
      skills_overwritten: [],
    };
  }

  const savedRow = await one(
    `INSERT INTO tuning_preset_template_configs(
       preset_id, skills_json, skill_sources_json, agents_md_text,
       default_harness, default_llm_provider, default_llm_model, default_reasoning_effort,
       configured_by, configured_at, updated_at
     ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),now())
     ON CONFLICT(preset_id) DO UPDATE SET
       skills_json=excluded.skills_json,
       skill_sources_json=excluded.skill_sources_json,
       agents_md_text=excluded.agents_md_text,
       default_harness=excluded.default_harness,
       default_llm_provider=excluded.default_llm_provider,
       default_llm_model=excluded.default_llm_model,
       default_reasoning_effort=excluded.default_reasoning_effort,
       configured_by=excluded.configured_by,
       updated_at=now()
     RETURNING *`,
    [
      preset.id, JSON.stringify(collectedSkills), JSON.stringify(skillSources), agentsMdText,
      nextHarness, nextProvider, nextModel, nextEffort, actor.id,
    ],
  );

  return {
    template: mergeBuiltinTemplateWithConfig(preset, savedRow),
    codexweb_sync: codexwebSync,
    imported_skills: skillSources,
  };
}

export async function createTaskTemplate(actor, rawInput) {
  await ensureTuningSchema();
  ensure(actor.role !== 'viewer', 'FORBIDDEN', '只读成员不能创建自定义任务模板', 403);
  const input = createTemplateSchema.parse(rawInput);
  const { amProjectName, projectPath } = sanitizeAmTemplateProjectName(input.name);
  const displayName = input.name.startsWith('AM-') ? input.name.slice(3).trim() || input.name : input.name;

  // Reject collision with built-in AM-* category names or existing custom templates
  const builtinConflict = Object.values(AM_PROJECT_CATEGORIES).some(c => c.name === amProjectName || c.path === projectPath);
  ensure(!builtinConflict, 'TEMPLATE_PROJECT_CONFLICT', `CodexWeb 目录「${amProjectName}」为内置大类保留名，请为自定义模板换一个名称`, 409);
  const existing = await one(`SELECT id, name FROM tuning_task_templates WHERE am_project_name=$1`, [amProjectName]);
  ensure(!existing, 'TEMPLATE_ALREADY_EXISTS', `已存在同名自定义模板对应目录「${amProjectName}」，请更换名称或先删除旧模板`, 409);

  const collectedSkills = [];
  const skillSources = [];
  const addSkill = (name, meta) => {
    const clean = String(name || '').trim();
    if (!clean) return;
    if (!collectedSkills.includes(clean)) collectedSkills.push(clean);
    if (meta) skillSources.push({ name: clean, ...meta, synced_at: new Date().toISOString() });
  };

  // 1. Persist directly uploaded Skill files/folders
  for (const up of input.uploaded_skills) {
    const persisted = await persistTemplateSkillBundle(up.name, up.files);
    addSkill(persisted.name, {
      source_type: 'uploaded',
      source_ref: `uploaded:${persisted.name}`,
      files_count: persisted.filesCount,
      bundle_sha256: persisted.bundleSha256.slice(0, 12),
    });
  }

  // 2. Import Skills from workspace paths or GitHub/HTTPS repo URLs
  for (const repoRef of input.skill_repo_sources) {
    const imported = await importSkillsFromRepoOrPath(repoRef);
    for (const item of imported) {
      addSkill(item.name, {
        source_type: item.sourceType,
        source_ref: item.sourceRef,
        files_count: item.filesCount,
        bundle_sha256: item.bundleSha256.slice(0, 12),
      });
    }
  }

  // 3. Merge selected existing CodexWeb skills
  for (const sk of input.skills) {
    if (!collectedSkills.includes(sk)) {
      addSkill(sk, { source_type: 'codexweb_existing', source_ref: sk });
    }
  }

  const agentsMdText = String(input.agents_md_text || '').trim() || [
    `# ${amProjectName}（${displayName} · AgentMesh 自定义协作模板）`,
    '',
    `- 本 Project 由 AgentMesh 自定义模板「${displayName}」自动创建，统一以 \`AM-\` 前缀与用户自建目录隔离。`,
    `- 每次任务执行时将在本目录下自动建立 \`TASK-<编号>-<任务名>\` 子目录存放会话、交接胶囊与交付产物。`,
    ...(input.description ? [`- 模块职责：${input.description}`] : []),
    ...(collectedSkills.length ? [`- 绑定 Skills：${collectedSkills.join(', ')}`] : []),
    '- 遵循用户自然语言目标导向，自主探测环境、沉淀可验证证据并向主控汇报进展。',
  ].join('\n');

  // 4. Immediately provision `projects/AM-<name>`, AGENTS.md, and all bound Skills on target CodexWeb!
  const codexwebSync = await provisionCustomTemplateOnCodexWeb(actor, input.target_agent_id, {
    amProjectName,
    projectPath,
    agentsMdText,
    requiredSkills: collectedSkills,
    overwriteAgentsMd: true,
  });

  const prefix = deriveTemplateBranchPrefix(displayName, 'mod');
  const row = await one(
    `INSERT INTO tuning_task_templates(
       id, name, branch_key_prefix, am_project_name, project_path, description,
       default_role, default_track, default_harness, default_llm_provider, default_llm_model, default_reasoning_effort, design_ready,
       skills_json, skill_sources_json, agents_md_text, created_by
     )
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
    [
      randomUUID(), displayName, prefix, amProjectName, projectPath, input.description || '',
      input.default_role, input.default_track, input.default_harness,
      input.default_llm_provider || '', input.default_llm_model || '', input.default_reasoning_effort || '',
      input.design_ready,
      JSON.stringify(collectedSkills), JSON.stringify(skillSources), agentsMdText, actor.id,
    ],
  );
  return {
    template: serializeCustomTemplateRow(row),
    codexweb_sync: codexwebSync,
    imported_skills: skillSources,
  };
}

export async function deleteTaskTemplate(actor, templateId) {
  await ensureTuningSchema();
  ensure(actor.role !== 'viewer', 'FORBIDDEN', '只读成员不能删除任务模板', 403);
  ensure(!BUILTIN_TASK_TEMPLATES.some(t => t.id === templateId), 'CANNOT_DELETE_BUILTIN_TEMPLATE', '内置预设模板不可删除', 400);
  const existing = await one(`SELECT * FROM tuning_task_templates WHERE id=$1`, [templateId]);
  ensure(existing, 'NOT_FOUND', '未找到指定自定义模板', 404);
  ensure(existing.created_by === actor.id || actor.role === 'admin', 'FORBIDDEN', '仅模板创建人或管理员可删除该自定义模板', 403);
  await db.query(`DELETE FROM tuning_task_templates WHERE id=$1`, [templateId]);
  return { ok: true, id: templateId, am_project_name: existing.am_project_name, project_path: existing.project_path };
}
