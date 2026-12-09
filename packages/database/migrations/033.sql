-- A singleton serializes policy edits and group membership edits against disclosure.
-- No groups are initially authorized: only current organization admins bypass policy.
CREATE TABLE resource_credential_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);
INSERT INTO resource_credential_policy(singleton) VALUES(true);

CREATE TABLE resource_credential_policy_groups (
  group_id uuid PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE
);

CREATE TABLE resource_private_keys (
  resource_id uuid PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
  sealed_password text NOT NULL
);
CREATE TABLE resource_jump_private_keys (
  resource_id uuid PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
  sealed_password text NOT NULL
);
CREATE TABLE resource_private_key_passphrases (
  resource_id uuid PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
  sealed_password text NOT NULL
);
CREATE TABLE resource_jump_private_key_passphrases (
  resource_id uuid PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
  sealed_password text NOT NULL
);
