CREATE TABLE members (
  id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{0,31}$'),
  name text NOT NULL,
  email text,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner','admin','member','viewer')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text UNIQUE NOT NULL,
  all_members boolean NOT NULL DEFAULT false
);
CREATE TABLE group_members (
  group_id uuid REFERENCES groups ON DELETE CASCADE, member_id text REFERENCES members,
  PRIMARY KEY (group_id,member_id)
);
CREATE TABLE web_sessions (
  hash text PRIMARY KEY, member_id text NOT NULL REFERENCES members, expires_at timestamptz NOT NULL
);
CREATE TABLE access_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), hash text UNIQUE NOT NULL, member_id text NOT NULL REFERENCES members,
  scope text NOT NULL CHECK (scope IN ('mcp','memory')), label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  last_used_at timestamptz, revoked_at timestamptz
);
CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, goal text NOT NULL DEFAULT '',
  owner_id text NOT NULL REFERENCES members, personal boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_personal_project ON projects (owner_id) WHERE personal;
CREATE TABLE project_members (
  project_id uuid REFERENCES projects ON DELETE CASCADE, member_id text REFERENCES members,
  role text NOT NULL CHECK (role IN ('maintainer','contributor','reviewer','viewer')),
  PRIMARY KEY(project_id,member_id)
);
CREATE TABLE project_groups (
  project_id uuid REFERENCES projects ON DELETE CASCADE, group_id uuid REFERENCES groups,
  role text NOT NULL CHECK (role IN ('maintainer','contributor','reviewer','viewer')),
  PRIMARY KEY(project_id,group_id)
);
CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  project_id uuid NOT NULL REFERENCES projects, title text NOT NULL, goal text NOT NULL,
  owner_id text NOT NULL REFERENCES members, assignee_id text REFERENCES members, reviewer_id text REFERENCES members,
  acceptance jsonb NOT NULL, constraints jsonb NOT NULL DEFAULT '[]',
  visibility text NOT NULL CHECK (visibility IN ('private','project','restricted')),
  status text NOT NULL CHECK (status IN ('draft','ready','in_progress','blocked','in_review','done','cancelled')),
  version integer NOT NULL DEFAULT 1, epoch integer NOT NULL DEFAULT 0,
  active_run_id uuid, acl_generation integer NOT NULL DEFAULT 1,
  template text NOT NULL DEFAULT 'general', sharing_intent text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tasks_project_number ON tasks(project_id,number DESC);
CREATE TABLE task_grants (
  task_id uuid REFERENCES tasks ON DELETE CASCADE, member_id text REFERENCES members,
  PRIMARY KEY(task_id,member_id)
);
CREATE TABLE bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), work_session_id uuid NOT NULL DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES tasks, member_id text NOT NULL REFERENCES members,
  generation integer NOT NULL DEFAULT 1, native_session_ref text,
  policy jsonb NOT NULL, policy_version text NOT NULL,
  assurance text NOT NULL CHECK (assurance IN ('agent_attested','web_confirmed')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','stopped','revoked')),
  created_at timestamptz NOT NULL DEFAULT now(), ended_at timestamptz, revoked_at timestamptz,
  UNIQUE(task_id,id)
);
CREATE INDEX bindings_actor_task ON bindings(member_id,task_id);
CREATE TABLE runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES tasks,
  binding_id uuid NOT NULL, member_id text NOT NULL REFERENCES members, epoch integer NOT NULL,
  reported_state text NOT NULL DEFAULT 'created', stage text,
  created_at timestamptz NOT NULL DEFAULT now(), last_reported_at timestamptz, update_due_at timestamptz,
  released_at timestamptz, release_reason text, source text NOT NULL,
  UNIQUE(task_id,epoch), UNIQUE(task_id,id),
  FOREIGN KEY(task_id,binding_id) REFERENCES bindings(task_id,id)
);
ALTER TABLE tasks ADD CONSTRAINT task_run_scope FOREIGN KEY(id,active_run_id) REFERENCES runs(task_id,id);
CREATE TABLE run_bindings (
  task_id uuid NOT NULL, run_id uuid NOT NULL, binding_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('observer','reporter')), PRIMARY KEY(run_id,binding_id),
  FOREIGN KEY(task_id,run_id) REFERENCES runs(task_id,id),
  FOREIGN KEY(task_id,binding_id) REFERENCES bindings(task_id,id)
);
CREATE TABLE checkpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL, run_id uuid NOT NULL,
  binding_id uuid NOT NULL, binding_generation integer NOT NULL, member_id text NOT NULL REFERENCES members,
  epoch integer NOT NULL, body jsonb NOT NULL, use_policy jsonb NOT NULL, source text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(task_id,id),
  FOREIGN KEY(task_id,run_id) REFERENCES runs(task_id,id),
  FOREIGN KEY(task_id,binding_id) REFERENCES bindings(task_id,id)
);
CREATE INDEX checkpoints_timeline ON checkpoints(task_id,created_at DESC);
CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES tasks,
  member_id text NOT NULL REFERENCES members, title text NOT NULL,
  latest integer NOT NULL DEFAULT 1, UNIQUE(task_id,id)
);
CREATE TABLE artifact_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL, document_id uuid NOT NULL,
  version integer NOT NULL, binding_id uuid, run_id uuid, checkpoint_id uuid, member_id text NOT NULL REFERENCES members,
  filename text NOT NULL, mime text NOT NULL, bytes bigint, sha256 text, source_refs jsonb NOT NULL DEFAULT '[]',
  kind text NOT NULL CHECK (kind IN ('inline_text','object','external_link','local_reference')),
  inline_text text, object_key uuid, reference text, artifact_state text NOT NULL DEFAULT 'committed',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(document_id,version), UNIQUE(task_id,id), UNIQUE(object_key),
  FOREIGN KEY(task_id,document_id) REFERENCES documents(task_id,id),
  FOREIGN KEY(task_id,binding_id) REFERENCES bindings(task_id,id),
  FOREIGN KEY(task_id,run_id) REFERENCES runs(task_id,id),
  FOREIGN KEY(task_id,checkpoint_id) REFERENCES checkpoints(task_id,id),
  CHECK (
    (kind='inline_text' AND inline_text IS NOT NULL AND object_key IS NULL) OR
    (kind='object' AND object_key IS NOT NULL AND inline_text IS NULL) OR
    (kind IN ('external_link','local_reference') AND reference IS NOT NULL AND inline_text IS NULL AND object_key IS NULL)
  )
);
CREATE INDEX artifacts_by_task ON artifact_versions(task_id,created_at DESC);
CREATE TABLE uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES tasks,
  binding_id uuid, run_id uuid, member_id text NOT NULL REFERENCES members,
  filename text NOT NULL, mime text NOT NULL, bytes bigint NOT NULL, sha256 text,
  actual_hash text, ticket_hash text UNIQUE NOT NULL, expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','stored','committed','expired')),
  version_id uuid REFERENCES artifact_versions,
  FOREIGN KEY(task_id,binding_id) REFERENCES bindings(task_id,id),
  FOREIGN KEY(task_id,run_id) REFERENCES runs(task_id,id)
);
CREATE TABLE submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES tasks,
  run_id uuid NOT NULL, binding_id uuid NOT NULL, member_id text NOT NULL REFERENCES members,
  epoch integer NOT NULL, task_version integer NOT NULL, snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(task_id,run_id) REFERENCES runs(task_id,id),
  FOREIGN KEY(task_id,binding_id) REFERENCES bindings(task_id,id),
  UNIQUE(task_id,id), UNIQUE(task_id,task_version)
);
CREATE TABLE reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), submission_id uuid UNIQUE NOT NULL REFERENCES submissions,
  member_id text NOT NULL REFERENCES members,
  decision text NOT NULL CHECK (decision IN ('accepted','changes_requested','rejected')),
  note text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES tasks,
  run_id uuid NOT NULL, binding_id uuid NOT NULL,
  from_member text NOT NULL REFERENCES members, to_member text NOT NULL REFERENCES members,
  capsule jsonb NOT NULL, state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','accepted','rejected','cancelled')),
  reconciled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  FOREIGN KEY(task_id,run_id) REFERENCES runs(task_id,id),
  FOREIGN KEY(task_id,binding_id) REFERENCES bindings(task_id,id)
);
CREATE UNIQUE INDEX handoffs_pending_task ON handoffs(task_id) WHERE state='pending';
CREATE TABLE operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), member_id text NOT NULL REFERENCES members,
  kind text NOT NULL, client_request_id uuid NOT NULL, request_hash text NOT NULL,
  task_id uuid REFERENCES tasks, binding_id uuid REFERENCES bindings,
  result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(member_id,kind,client_request_id)
);
CREATE TABLE events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, task_id uuid REFERENCES tasks,
  member_id text NOT NULL REFERENCES members, binding_id uuid REFERENCES bindings,
  kind text NOT NULL, refs jsonb NOT NULL DEFAULT '{}', source text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_events ON events(task_id,id DESC);
CREATE TABLE questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES tasks,
  author_id text NOT NULL REFERENCES members, target_id text REFERENCES members,
  body text NOT NULL, kind text NOT NULL CHECK (kind IN ('comment','question')),
  answer text, answered_by text REFERENCES members, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE knowledge (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id uuid NOT NULL REFERENCES tasks,
  binding_id uuid REFERENCES bindings, checkpoint_id uuid REFERENCES checkpoints,
  member_id text NOT NULL REFERENCES members, kind text NOT NULL CHECK (kind IN ('wiki','memory','retrospective')),
  title text NOT NULL, body text NOT NULL, source_refs jsonb NOT NULL DEFAULT '[]',
  visibility text NOT NULL CHECK (visibility IN ('private','task')),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','in_review','published','withdrawn')),
  generation integer NOT NULL DEFAULT 1, index_state text NOT NULL DEFAULT 'not_requested',
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(checkpoint_id,kind)
);
CREATE TABLE collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), member_id text NOT NULL REFERENCES members,
  name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
);
CREATE TABLE collection_items (
  collection_id uuid REFERENCES collections, knowledge_id uuid REFERENCES knowledge, PRIMARY KEY (collection_id,knowledge_id)
);
CREATE TABLE collection_grants (
  collection_id uuid REFERENCES collections, member_id text REFERENCES members, revoked_at timestamptz,
  PRIMARY KEY (collection_id,member_id)
);
CREATE TABLE reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), member_id text NOT NULL REFERENCES members,
  project_id uuid REFERENCES projects, day date NOT NULL,
  revision integer NOT NULL, body text NOT NULL, sources jsonb NOT NULL,
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','published','withdrawn')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT(member_id,project_id,day,revision)
);
CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), member_id text NOT NULL REFERENCES members,
  task_id uuid REFERENCES tasks, kind text NOT NULL, dedupe text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz
);
CREATE TABLE resources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text UNIQUE NOT NULL, node text NOT NULL,
  cards text[] NOT NULL, tags text[] NOT NULL DEFAULT '{}', verification text NOT NULL DEFAULT 'unknown',
  checked_at timestamptz, version integer NOT NULL DEFAULT 1
);
CREATE TABLE reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), resource_id uuid NOT NULL REFERENCES resources,
  task_id uuid NOT NULL REFERENCES tasks, member_id text NOT NULL REFERENCES members, cards text[] NOT NULL,
  start_at timestamptz NOT NULL, end_at timestamptz NOT NULL, released_at timestamptz, evidence text,
  created_at timestamptz NOT NULL DEFAULT now(), CHECK(start_at < end_at)
);
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL, dedupe text UNIQUE NOT NULL,
  payload jsonb NOT NULL, state text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0, run_after timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz, remote_operation_id text, error text,
  created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
CREATE INDEX jobs_claim ON jobs(state,run_after) WHERE state IN ('pending','working','retry');
CREATE TABLE audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor text REFERENCES members, action text NOT NULL,
  target text, result text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
