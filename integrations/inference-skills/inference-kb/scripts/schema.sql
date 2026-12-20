PRAGMA foreign_keys = ON;

CREATE TABLE index_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE cases (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'deprecated', 'superseded')),
    assessment TEXT NOT NULL CHECK (assessment IN ('supported', 'refuted', 'unresolved')),
    hardware TEXT NOT NULL,
    framework TEXT NOT NULL,
    framework_version TEXT NOT NULL,
    model TEXT NOT NULL,
    environment_json TEXT NOT NULL CHECK (json_valid(environment_json)),
    workload_json TEXT NOT NULL CHECK (json_valid(workload_json)),
    symptom_summary TEXT NOT NULL,
    evidence_path TEXT NOT NULL,
    file_path TEXT UNIQUE NOT NULL,
    content_sha256 TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX cases_environment ON cases(hardware, framework, model, framework_version, status);
CREATE INDEX cases_framework ON cases(framework, status);

CREATE TABLE case_tags (
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    tag_type TEXT NOT NULL,
    tag_value TEXT NOT NULL,
    PRIMARY KEY (case_id, tag_type, tag_value)
) WITHOUT ROWID;
CREATE INDEX case_tags_value ON case_tags(tag_value, tag_type, case_id);

CREATE TABLE case_relations (
    case_id TEXT NOT NULL REFERENCES cases(id),
    supersedes_id TEXT NOT NULL REFERENCES cases(id),
    PRIMARY KEY (case_id, supersedes_id),
    CHECK (case_id <> supersedes_id)
) WITHOUT ROWID;
CREATE INDEX case_relations_replaced ON case_relations(supersedes_id, case_id);

CREATE VIRTUAL TABLE cases_fts USING fts5(
    title_seg,
    tags_synonyms_seg,
    symptom_seg,
    negative_seg,
    cause_fix_seg,
    tokenize = 'unicode61'
);

CREATE TABLE publication_receipts (
    request_key TEXT PRIMARY KEY,
    case_id TEXT NOT NULL,
    version_sha256 TEXT NOT NULL,
    index_version TEXT NOT NULL,
    case_count INTEGER NOT NULL,
    input_sha256 TEXT
) WITHOUT ROWID;
