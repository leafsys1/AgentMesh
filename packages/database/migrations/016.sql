ALTER TABLE resources ADD COLUMN ip_address inet,
  ADD COLUMN account_name text,
  ADD COLUMN customer text,
  ADD COLUMN lease_expires_at timestamptz,
  ADD COLUMN notes text;

CREATE TABLE resource_passwords (
  resource_id uuid PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
  sealed_password text NOT NULL
);

UPDATE tasks t SET status='blocked',version=t.version+1
FROM runs r WHERE t.active_run_id=r.id AND r.released_at IS NULL
  AND r.reported_state='paused' AND t.status='in_progress';
