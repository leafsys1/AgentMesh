ALTER TABLE reports ADD COLUMN published_group_id uuid REFERENCES groups(id);
ALTER TABLE reports ADD COLUMN group_snapshot jsonb;
CREATE INDEX reports_published_group ON reports(published_group_id,day DESC)
  WHERE state='published' AND published_group_id IS NOT NULL;
