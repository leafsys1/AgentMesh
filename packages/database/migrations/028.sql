CREATE TABLE hindsight_source_moves (
  knowledge_id uuid PRIMARY KEY REFERENCES knowledge(id) ON DELETE CASCADE,
  generation integer NOT NULL CHECK (generation>0),
  state text NOT NULL DEFAULT 'copying' CHECK (state IN ('copying','verified','verified_empty','retired','cancelled')),
  export_operation_id uuid,
  import_attempted boolean NOT NULL DEFAULT false,
  import_operation_id uuid,
  archive_sha256 text CHECK (archive_sha256 IS NULL OR archive_sha256 ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (state NOT IN ('verified','verified_empty','retired') OR archive_sha256 IS NOT NULL)
);
