ALTER TABLE access_tokens ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT access_token_deletion_requires_revocation CHECK (deleted_at IS NULL OR revoked_at IS NOT NULL);
