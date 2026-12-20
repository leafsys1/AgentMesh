#!/usr/bin/env python3
import argparse
import base64
import hashlib
import json
import logging
import os
import re
import sqlite3
import tempfile
import unicodedata
from contextlib import closing, contextmanager
from datetime import date
from pathlib import Path

import fcntl
import jieba
import yaml


ROOT = Path(__file__).resolve().parents[1]
SCHEMA = Path(__file__).with_name('schema.sql')
ENV_FIELDS = ('hardware', 'framework', 'framework_version', 'framework_commit', 'model', 'topology')
STATUSES = {'active', 'deprecated', 'superseded'}
ASSESSMENTS = {'supported', 'refuted', 'unresolved'}
EVIDENCE_KINDS = {'source_check', 'component', 'controlled_service', 'formal_e2e'}
SECTIONS = {
    '现象': 'symptom', 'symptom': 'symptom',
    '机制': 'cause', '根因': 'cause', 'root cause': 'cause',
    '结果': 'fix', '有效解法': 'fix', 'verified fix': 'fix',
    '反例与边界': 'negative', '失败尝试与适用反例': 'negative',
    'negative results & counter-examples': 'negative',
    '复用前检查': 'checks', '复用前必查清单': 'checks', 'verification checklist': 'checks',
}
TOKEN_RE = re.compile(r'[\u3400-\u9fff]+|(?:--)?[a-z0-9]+(?:[._-][a-z0-9]+)*')
STOP_WORDS = {'的', '了', '吗', '都', '在', '上', '是', '和', '有', '为什么', '怎么', '还是', '才'}
jieba.setLogLevel(logging.ERROR)


def normalize(value):
    return ' '.join(unicodedata.normalize('NFKC', value).casefold().split())


def tokenize(text):
    tokens = []
    for part in TOKEN_RE.findall(normalize(text)):
        if '\u3400' <= part[0] <= '\u9fff':
            tokens.extend(word for word in jieba.cut_for_search(part, HMM=False) if word not in STOP_WORDS)
        else:
            tokens.extend(piece for piece in re.split(r'[._-]+', part) if piece)
    return tokens


def normalized_environment(environment, taxonomy):
    values = {}
    for field in ENV_FIELDS:
        field_value = environment.get(field)
        value = normalize(str(field_value)) if field_value is not None else ''
        if not value:
            continue
        for canonical, aliases in taxonomy.get('environment_aliases', {}).get(field, {}).items():
            if value in {normalize(canonical), *(normalize(alias) for alias in aliases)}:
                value = normalize(canonical)
                break
        values[field] = value
    return values


def read_taxonomy(root):
    data = yaml.safe_load((root / 'taxonomy.yaml').read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError('taxonomy.yaml 必须是映射')
    for field in ('subsystems', 'metrics'):
        string_list(data.get(field), field)
    for term, aliases in data.get('synonyms', {}).items():
        string_list(aliases, term)
    return data


def string_list(value, field):
    if not isinstance(value, list) or any(not isinstance(term, str) or not term.strip() for term in value):
        raise ValueError(f'{field} 必须是非空字符串组成的列表')
    return value


def case_id(value):
    if not isinstance(value, str) or not re.fullmatch(r'(?:INF|CASE)(?:-[A-Z0-9]+)+', value):
        raise ValueError('条目 ID 以 INF- 或 CASE- 开头，例如 INF-KV-HICACHE-QUEUE')
    return value


def parse_case(raw, taxonomy):
    text = raw.decode('utf-8').replace('\r\n', '\n')
    frontmatter = re.match(r'\A---\s*\n(.*?)\n---[ \t]*\n', text, re.S)
    if not frontmatter:
        raise ValueError('案例缺少 YAML frontmatter')
    try:
        data = yaml.safe_load(frontmatter[1])
    except yaml.YAMLError as exc:
        raise ValueError(f'案例 YAML 无效: {exc}') from exc
    if not isinstance(data, dict):
        raise ValueError('案例 frontmatter 必须是映射')
    identifier = case_id(data.get('id'))
    if not isinstance(data.get('title'), str) or not data['title'].strip():
        raise ValueError('案例缺少 title')
    if data.get('status') not in STATUSES or data.get('assessment') not in ASSESSMENTS:
        raise ValueError('案例的 status 或 assessment 无效')
    try:
        data['updated_at'] = date.fromisoformat(str(data.get('updated_at'))).isoformat()
    except ValueError as exc:
        raise ValueError('updated_at 应为 YYYY-MM-DD') from exc
    for field in ('env', 'workload'):
        if not isinstance(data.get(field), dict):
            raise ValueError(f'{field} 必须是映射')
    for field in ENV_FIELDS:
        value = data['env'].get(field)
        if value is not None and not isinstance(value, str):
            raise ValueError(f'env.{field} 必须是字符串或 null')
    string_list(data['env'].get('model_arch', []), 'model_arch')
    for field in ('subsystems', 'metrics', 'terms', 'code_symbols', 'errors', 'supersedes'):
        data[field] = string_list(data.get(field, []), field)
        if field in taxonomy and set(data[field]) - set(taxonomy[field]):
            raise ValueError(f'{field} 存在未登记标签: {set(data[field]) - set(taxonomy[field])}')
    if data.get('evidence_path') != f'artifacts/{identifier}':
        raise ValueError(f'evidence_path 应为 artifacts/{identifier}')

    sections = {}
    name = None
    fence = None
    for line in text[frontmatter.end():].splitlines():
        delimiter = re.match(r'^\s*(`{3,}|~{3,})', line)
        if delimiter:
            mark = delimiter[1][0]
            fence = None if fence == mark else fence or mark
        if fence is None and line.startswith('## '):
            heading = normalize(re.sub(r'^\d+\.\s*', '', line[3:]).split('（')[0].split('(')[0])
            name = SECTIONS.get(heading)
            if name in sections:
                raise ValueError(f'案例重复小节: {line}')
        if name is not None:
            if fence is None and line.startswith('## '):
                sections[name] = []
            else:
                sections[name].append(line)
    sections = {key: '\n'.join(lines).strip() for key, lines in sections.items()}
    missing = set(SECTIONS.values()) - {key for key, value in sections.items() if value}
    if missing:
        raise ValueError(f'案例缺少正文小节: {", ".join(sorted(missing))}')
    return data, sections


def confined_path(root, relative, *, must_exist=True):
    if not isinstance(relative, str) or not relative or Path(relative).is_absolute():
        raise ValueError('需要登记的项目相对路径')
    path = (root / relative).resolve()
    if not path.is_relative_to(root.resolve()) or (must_exist and not path.is_file()):
        raise ValueError(f'路径超出项目或文件不可读: {relative}')
    return path


def read_manifest(root, data, *, require_files=False):
    path = confined_path(root, f"{data['evidence_path']}/manifest.json", must_exist=False)
    manifest = json.loads(path.read_text(encoding='utf-8'))
    entries = manifest.get('evidence') if isinstance(manifest, dict) else None
    return validate_evidence(root, entries, require_files=require_files)


def validate_evidence(root, entries, *, require_files=True):
    if not isinstance(entries, list) or not entries:
        raise ValueError('原件清单必须含非空的 evidence 列表')
    names = set()
    for evidence in entries:
        if not isinstance(evidence, dict):
            raise ValueError('每项原件应为对象')
        name = evidence.get('name')
        if not isinstance(name, str) or not name or name in names:
            raise ValueError('原件名缺失或重复')
        if evidence.get('kind') not in EVIDENCE_KINDS or not isinstance(evidence.get('run_id'), str) or not evidence['run_id']:
            raise ValueError('原件需有 run_id 和合法 kind')
        checksum = evidence.get('sha256')
        if checksum is not None and (not isinstance(checksum, str) or not re.fullmatch(r'[0-9a-f]{64}', checksum)):
            raise ValueError('原件 SHA-256 应为 64 位小写十六进制摘要')
        names.add(name)
        confined_path(root.parent, evidence.get('path'), must_exist=require_files)
        string_list(evidence.get('fields', []), 'fields')
    return entries


def tags_for(data, taxonomy):
    groups = {
        'subsystem': data['subsystems'], 'metric': data['metrics'],
        'model_arch': data['env'].get('model_arch', []), 'symbol': data['code_symbols'],
        'error': data['errors'], 'term': data['terms'], 'id': [data['id']],
    }
    tags = {(group, normalize(value)) for group, values in groups.items() for value in values}
    for tag in data['subsystems'] + data['metrics']:
        tags.update(('alias', normalize(value)) for value in taxonomy.get('synonyms', {}).get(tag, []))
    return sorted(tags)


def index_path(root):
    return root / '.cache' / 'kb_index.db'


def write_atomic(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def previous_publication(root, key):
    database = index_path(root)
    if not database.is_file():
        return None
    with closing(sqlite3.connect(database.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='publication_receipts'").fetchone():
            return None
        columns = {column[1] for column in db.execute('PRAGMA table_info(publication_receipts)')}
        binding = 'input_sha256' if 'input_sha256' in columns else 'NULL'
        row = db.execute(f'SELECT case_id, version_sha256, index_version, case_count, {binding} FROM publication_receipts '
                         'WHERE request_key=?', (key,)).fetchone()
    if row:
        return {'status': 'already_published', 'case_id': row[0], 'version_sha256': row[1],
                'index_version': row[2], 'cases': row[3], 'database': str(database), 'input_sha256': row[4]}
    return None


def publication_journal(root):
    return index_path(root).with_name('pending-publication.json')


def begin_publication(root, identifier, key, markdown, manifest, draft_manifest):
    # Save the exact prior bytes before changing any file. The receipt in the
    # atomically replaced index is the commit marker, including after a hard exit.
    old_files = [base64.b64encode(raw).decode('ascii') if raw is not None else None
                 for raw in (markdown, manifest, draft_manifest)]
    record = {'case_id': identifier, 'request_key': key, 'old_files': old_files}
    write_atomic(publication_journal(root), json.dumps(record).encode())


def unpublished_files(root):
    journal = publication_journal(root)
    if not journal.is_file():
        return {}
    record = json.loads(journal.read_bytes())
    if previous_publication(root, record['request_key']):
        return {}
    identifier = case_id(record['case_id'])
    paths = (f'cases/{identifier}.md', f'artifacts/{identifier}/manifest.json',
             f'drafts/{identifier}.evidence.json')
    return {confined_path(root, path, must_exist=False): base64.b64decode(raw, validate=True) if raw is not None else None
            for path, raw in zip(paths, record['old_files'], strict=True)}


def finish_publication(root):
    publication_journal(root).unlink(missing_ok=True)


def recover_publication(root):
    if publication_journal(root).exists():
        for path, previous in unpublished_files(root).items():
            if previous is None:
                path.unlink(missing_ok=True)
            else:
                write_atomic(path, previous)
        finish_publication(root)


@contextmanager
def writer_lock(root):
    directory = index_path(root).parent
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / 'write.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        recover_publication(root)
        yield


@contextmanager
def reader_lock(root, *, snapshot=False):
    path = index_path(root).with_name('write.lock')
    try:
        lock = path.open('rb')
    except FileNotFoundError:
        path.parent.mkdir(parents=True, exist_ok=True)
        lock = path.open('ab')
    with lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        if snapshot:
            yield unpublished_files(root)
        else:
            if publication_journal(root).exists():
                fcntl.flock(lock, fcntl.LOCK_EX)
                recover_publication(root)
                fcntl.flock(lock, fcntl.LOCK_SH)
            yield


def build_locked(root, *, publication=None):
    destination = index_path(root)
    taxonomy = read_taxonomy(root)
    schema = SCHEMA.read_text(encoding='utf-8')
    checksum = hashlib.sha256((schema + json.dumps(taxonomy, sort_keys=True)).encode())
    checksum.update(Path(__file__).with_name('search.sql').read_bytes())
    fd, temporary_path = tempfile.mkstemp(prefix='kb-index-', suffix='.db', dir=destination.parent)
    os.close(fd)
    temporary = Path(temporary_path)
    relations = []
    count = 0
    try:
        with closing(sqlite3.connect(temporary, uri=True)) as db:
            db.executescript(schema)
            with db:
                if destination.is_file():
                    db.execute('ATTACH DATABASE ? AS previous', (destination.resolve().as_uri() + '?mode=ro',))
                    if db.execute("SELECT 1 FROM previous.sqlite_master WHERE name='publication_receipts'").fetchone():
                        columns = {col[1] for col in db.execute('PRAGMA previous.table_info(publication_receipts)')}
                        binding = 'input_sha256' if 'input_sha256' in columns else 'NULL'
                        db.execute('INSERT INTO publication_receipts SELECT request_key, case_id, version_sha256, '
                                   f'index_version, case_count, {binding} FROM previous.publication_receipts')
                for path in sorted((root / 'cases').glob('*.md')):
                    raw = path.read_bytes()
                    data, sections = parse_case(raw, taxonomy)
                    if path.stem != data['id']:
                        raise ValueError(f'文件名与案例 ID 不一致: {path.name}')
                    fingerprint = hashlib.sha256(raw).hexdigest()
                    checksum.update(fingerprint.encode())
                    manifest = confined_path(root, f"{data['evidence_path']}/manifest.json", must_exist=False)
                    if manifest.is_file():
                        checksum.update(hashlib.sha256(manifest.read_bytes()).digest())
                    environment = normalized_environment(data['env'], taxonomy)
                    row = db.execute(
                        'INSERT INTO cases VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                        (data['id'], data['title'], data['status'], data['assessment'],
                         *(environment.get(field, '') for field in ('hardware', 'framework', 'framework_version', 'model')),
                         json.dumps(environment, ensure_ascii=False), json.dumps(data['workload'], ensure_ascii=False, default=str),
                         ' '.join(sections['symptom'].split())[:200], data['evidence_path'], path.relative_to(root).as_posix(),
                         fingerprint, data['updated_at']),
                    )
                    tags = tags_for(data, taxonomy)
                    db.executemany('INSERT INTO case_tags VALUES (?, ?, ?)', ((data['id'], *tag) for tag in tags))
                    indexed = [data['title'], ' '.join([*(value for _, value in tags), *environment.values()]),
                               sections['symptom'], sections['negative'],
                               ' '.join(sections[key] for key in ('cause', 'fix', 'checks'))]
                    db.execute('''INSERT INTO cases_fts(
                        rowid, title_seg, tags_synonyms_seg, symptom_seg, negative_seg, cause_fix_seg
                    ) VALUES (?, ?, ?, ?, ?, ?)''', (row.lastrowid, *(' '.join(tokenize(value)) for value in indexed)))
                    relations.extend((data['id'], previous) for previous in data['supersedes'])
                    count += 1
                db.executemany('INSERT INTO case_relations VALUES (?, ?)', relations)
                cycle = db.execute('''WITH RECURSIVE ancestry(origin, previous) AS (
                      SELECT case_id, supersedes_id FROM case_relations UNION
                      SELECT ancestry.origin, links.supersedes_id FROM ancestry
                      JOIN case_relations AS links ON links.case_id = ancestry.previous
                    ) SELECT origin FROM ancestry WHERE origin = previous LIMIT 1''').fetchone()
                if cycle:
                    raise ValueError(f'条目更正链成环: {cycle[0]}')
                db.execute("INSERT INTO index_meta VALUES ('version', ?)", (checksum.hexdigest(),))
                if publication:
                    key, identifier, version, input_sha = publication
                    db.execute('INSERT INTO publication_receipts VALUES (?, ?, ?, ?, ?, ?)',
                               (key, identifier, version, checksum.hexdigest(), count, input_sha))
                db.execute("INSERT INTO cases_fts(cases_fts) VALUES('integrity-check')")
            if db.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
                raise ValueError('SQLite 索引检查失败')
        os.replace(temporary, destination)
        return {'cases': count, 'index_version': checksum.hexdigest(), 'database': str(destination)}
    finally:
        temporary.unlink(missing_ok=True)


def build_index(root=ROOT):
    with writer_lock(root):
        return build_locked(root)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='从 cases/*.md 重建 SQLite 检索索引')
    parser.parse_args()
    print(json.dumps(build_index(), ensure_ascii=False, indent=2))
