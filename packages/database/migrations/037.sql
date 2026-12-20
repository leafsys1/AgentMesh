-- General A2A Collaboration Workflows, Delegated Grants, Oversight, Templates & Preset Skill Configs (v1.3.99)
ALTER TABLE tuning_workflows ALTER COLUMN codexweb_origin SET DEFAULT '';
ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS target_agent_id text NOT NULL DEFAULT '';
ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS target_agent_name text NOT NULL DEFAULT '';
ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS target_agent_kind text NOT NULL DEFAULT 'managed';
ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS candidate_resources_json jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS resource_history_json jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE tuning_workflows ADD COLUMN IF NOT EXISTS closeout_json jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE tuning_workflows DROP CONSTRAINT IF EXISTS tuning_workflows_stage_check;
ALTER TABLE tuning_workflows ADD CONSTRAINT tuning_workflows_stage_check CHECK (stage IN ('single_boot_baseline','bottleneck_profile','parallel_explore','formal_verify','delivery_closeout','independent_review','completed','paused','aborted'));

ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS harness text NOT NULL DEFAULT 'dsh';
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS llm_provider text NOT NULL DEFAULT '';
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS llm_model text NOT NULL DEFAULT '';
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS reasoning_effort text NOT NULL DEFAULT '';
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS skills_json jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS agents_preset_mode text NOT NULL DEFAULT 'overlay';
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS agents_preset_text text NOT NULL DEFAULT '';
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS current_resource_node text;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS runtime_context_json jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS handoff_history_json jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS step_flow_json jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS assignee_member_id text;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS delegation_status text NOT NULL DEFAULT 'none';
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS delegation_json jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS target_agent_id text;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS target_agent_name text;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS target_agent_kind text;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS target_agent_owner_id text;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS codexweb_grant_id text;
ALTER TABLE tuning_branches DROP CONSTRAINT IF EXISTS tuning_branches_status_check;
ALTER TABLE tuning_branches ADD CONSTRAINT tuning_branches_status_check CHECK (status IN ('queued','idle','running','paused','paused_guardrail','quarantined','waiting_answer','signed','completed','cancelled'));

ALTER TABLE tuning_dispatches ADD COLUMN IF NOT EXISTS target_agent_id text NOT NULL DEFAULT '';
ALTER TABLE tuning_dispatches ADD COLUMN IF NOT EXISTS harness text NOT NULL DEFAULT 'dsh';
ALTER TABLE tuning_dispatches ADD COLUMN IF NOT EXISTS objective_version integer;

ALTER TABLE tuning_leases DROP CONSTRAINT IF EXISTS tuning_leases_state_check;
ALTER TABLE tuning_leases ADD CONSTRAINT tuning_leases_state_check CHECK (state IN ('active','stopping','quarantined','released','preempted'));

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
);
CREATE INDEX IF NOT EXISTS idx_tuning_grants_wf_scope ON tuning_codexweb_grants(workflow_id, scope_kind, scope_ref, status);
CREATE INDEX IF NOT EXISTS idx_tuning_grants_agent ON tuning_codexweb_grants(agent_id, grantor_member_id, status);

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
  project_path text NOT NULL DEFAULT 'projects/AM-独立监管审计',
  skills_json jsonb NOT NULL DEFAULT '["agent-led-inference-tuner","inference-reproduction","inference-request-trace","inference-kb"]'::jsonb,
  auto_mode boolean NOT NULL DEFAULT true,
  max_auto_debate_rounds integer NOT NULL DEFAULT 3,
  auto_state_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tuning_overseers_wf ON tuning_overseers(workflow_id, status);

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
  authored_by text NOT NULL DEFAULT 'human_override',
  resolved_mode text NOT NULL DEFAULT '',
  debate_rounds integer NOT NULL DEFAULT 0,
  escalated_to_human boolean NOT NULL DEFAULT false,
  source_dispatch_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tuning_findings_wf_ver ON tuning_oversight_findings(workflow_id, objective_version, severity, status);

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
);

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
);
