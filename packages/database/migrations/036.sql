-- Tuning Agent Control Plane (AM-TUNE-04 v0.4.2)
CREATE TABLE tuning_workflows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id),
  title text NOT NULL,
  model_name text NOT NULL,
  framework_name text NOT NULL,
  hardware_profile text NOT NULL DEFAULT 'Ascend 910C 16-Die',
  objective_version integer NOT NULL DEFAULT 1,
  objective_json jsonb NOT NULL,
  baseline_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  current_best_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  stage text NOT NULL DEFAULT 'single_boot_baseline'
    CHECK (stage IN ('single_boot_baseline','bottleneck_profile','parallel_explore','formal_verify','independent_review','completed','paused','aborted')),
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running','paused','waiting_review','completed','aborted')),
  epoch integer NOT NULL DEFAULT 1,
  guardrail_config jsonb NOT NULL DEFAULT '{"hard_token_cutoff":null,"no_progress_review_rounds":3,"offline_failsafe_multiplier":2}'::jsonb,
  guardrail_state jsonb NOT NULL DEFAULT '{"status":"healthy","total_tokens":0,"review_requested_at":null,"auto_paused_branches":[]}'::jsonb,
  waiver_json jsonb,
  delivery_review_json jsonb,
  codexweb_origin text NOT NULL DEFAULT 'https://172.16.111.100:18788',
  created_by text NOT NULL REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tuning_workflows_project ON tuning_workflows(project_id, updated_at DESC);

CREATE TABLE tuning_branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES tuning_workflows(id) ON DELETE CASCADE,
  branch_key text NOT NULL,
  title text NOT NULL,
  role text NOT NULL CHECK (role IN ('master','framework','operator','verifier')),
  track text NOT NULL CHECK (track IN ('lead','track_fast','track_formal','standalone_op')),
  project_path text NOT NULL,
  skill_ref text NOT NULL,
  design_ready boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','paused','paused_guardrail','quarantined','waiting_answer','signed','completed','cancelled')),
  epoch integer NOT NULL DEFAULT 1,
  quarantine_reason text,
  dies_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  latest_metric_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  metric_objective_version integer NOT NULL DEFAULT 1,
  signed_at timestamptz,
  signed_by text REFERENCES members(id),
  signed_objective_version integer,
  session_id text,
  session_url text,
  last_summary text NOT NULL DEFAULT '',
  tokens_used bigint NOT NULL DEFAULT 0,
  no_progress_rounds integer NOT NULL DEFAULT 0,
  guardrail_review_pending boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(workflow_id, branch_key)
);
CREATE INDEX tuning_branches_workflow ON tuning_branches(workflow_id, role, branch_key);

CREATE TABLE tuning_leases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES tuning_workflows(id) ON DELETE CASCADE,
  branch_key text NOT NULL,
  server_id text NOT NULL,
  die_id integer NOT NULL CHECK (die_id >= 0 AND die_id <= 15),
  state text NOT NULL CHECK (state IN ('active','quarantined','released')),
  owner_token uuid NOT NULL DEFAULT gen_random_uuid(),
  generation integer NOT NULL DEFAULT 1,
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX tuning_leases_live_die ON tuning_leases(server_id, die_id) WHERE state IN ('active','quarantined');
CREATE INDEX tuning_leases_workflow ON tuning_leases(workflow_id, branch_key, state);

CREATE TABLE tuning_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workflow_id uuid NOT NULL REFERENCES tuning_workflows(id) ON DELETE CASCADE,
  branch_key text,
  kind text NOT NULL,
  actor_id text REFERENCES members(id),
  title text NOT NULL,
  detail_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tuning_events_workflow ON tuning_events(workflow_id, id DESC);

CREATE TABLE tuning_waits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES tuning_workflows(id) ON DELETE CASCADE,
  from_branch text NOT NULL,
  to_branch text NOT NULL,
  question text NOT NULL,
  answer text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','cancelled')),
  created_by text NOT NULL REFERENCES members(id),
  answered_by text REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz
);
CREATE INDEX tuning_waits_workflow ON tuning_waits(workflow_id, status, created_at DESC);

CREATE TABLE tuning_experiments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES tuning_workflows(id) ON DELETE CASCADE,
  branch_key text NOT NULL,
  run_label text NOT NULL,
  objective_version integer NOT NULL DEFAULT 1,
  stale_for_objective boolean NOT NULL DEFAULT false,
  ttft_ms double precision,
  tpot_ms double precision,
  throughput_tps double precision,
  accuracy_ok boolean,
  accuracy_note text NOT NULL DEFAULT '',
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  evidence_ref text NOT NULL DEFAULT '',
  accepted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tuning_experiments_workflow ON tuning_experiments(workflow_id, created_at DESC);

CREATE TABLE tuning_dispatches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES tuning_workflows(id) ON DELETE CASCADE,
  branch_key text NOT NULL,
  epoch integer NOT NULL,
  action text NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  payload_json jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','acked','failed','superseded')),
  claimed_by text,
  ack_epoch integer,
  result_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tuning_dispatches_pending ON tuning_dispatches(status, created_at) WHERE status IN ('pending','claimed');
