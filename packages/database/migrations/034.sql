-- 每个人自己决定「每天自动整理的日报」是只存草稿，还是直接发布到某个群组。
-- 没有记录的用户默认只生成草稿，需要手动发布。
CREATE TABLE member_report_preferences (
  member_id text PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  auto_publish boolean NOT NULL DEFAULT false,
  publish_group_id uuid REFERENCES groups(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
