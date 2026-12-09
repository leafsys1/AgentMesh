ALTER TABLE resources
  ADD COLUMN port integer NOT NULL DEFAULT 22 CHECK (port BETWEEN 1 AND 65535),
  ADD COLUMN jump_host inet,
  ADD COLUMN jump_port integer CHECK (jump_port BETWEEN 1 AND 65535),
  ADD COLUMN jump_account text,
  ADD COLUMN health_state text,
  ADD COLUMN health_message text,
  ADD COLUMN health_checked_at timestamptz,
  ADD COLUMN health_detail jsonb;

ALTER TABLE resources ADD CONSTRAINT resources_health_state_check
  CHECK (health_state IS NULL OR health_state IN ('idle','allocated','computing','unhealthy','unreachable','unknown'));

-- 第一跳允许任意重复的 host/port：同一堡垒机的不同主机常以账户名区分，故此处不加唯一约束。

CREATE TABLE resource_jump_passwords (
  resource_id uuid PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
  sealed_password text NOT NULL
);

CREATE TABLE resource_cards (
  resource_id uuid NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  card text NOT NULL,
  state text NOT NULL CHECK (state IN ('idle','allocated','computing','unhealthy','unknown')),
  aicore integer,
  hbm_used_mb integer,
  hbm_total_mb integer,
  health text,
  processes jsonb NOT NULL DEFAULT '[]',
  message text,
  sampled_at timestamptz NOT NULL,
  PRIMARY KEY(resource_id,card)
);

-- 已有登记的端口写在标签里（例如「武清910B1(端口2201)」），迁移时回填到端口列。
UPDATE resources SET port=(regexp_match(label,'端口\s*(\d+)'))[1]::int
  WHERE port=22 AND label ~ '端口\s*\d+';

CREATE TABLE github_feed_state (
  repository text PRIMARY KEY,
  etag text,
  state text NOT NULL DEFAULT 'pending',
  error text,
  checked_at timestamptz,
  fetched_at timestamptz
);

CREATE TABLE github_feed_items (
  repository text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('pull','issue')),
  number integer NOT NULL,
  title text NOT NULL,
  url text NOT NULL,
  author text,
  state text,
  draft boolean NOT NULL DEFAULT false,
  comments integer NOT NULL DEFAULT 0,
  activity_at timestamptz NOT NULL,
  opened_at timestamptz,
  latest_comment jsonb,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(repository,kind,number)
);

CREATE INDEX github_feed_recent ON github_feed_items(activity_at DESC);
