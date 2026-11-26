ALTER TABLE members ADD COLUMN deleted_at timestamptz;
ALTER TABLE members ADD CONSTRAINT members_deleted_inactive CHECK (deleted_at IS NULL OR NOT active);
