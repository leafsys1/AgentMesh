-- 仓库 PR/Issue 评论通知：谁订阅、以及通知里带上仓库信息（这类通知没有关联任务）。
CREATE TABLE repository_watch (
  member_id text PRIMARY KEY REFERENCES members,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE notifications ADD COLUMN payload jsonb;
