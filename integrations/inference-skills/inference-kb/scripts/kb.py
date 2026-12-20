#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import re
import sqlite3
import subprocess
from contextlib import closing, nullcontext
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from build_index import (
    ENV_FIELDS, ROOT, TOKEN_RE, build_index, build_locked, case_id, confined_path, index_path,
    normalize, normalized_environment, parse_case, reader_lock, read_taxonomy, string_list,
    tokenize, validate_evidence, writer_lock, write_atomic, begin_publication, finish_publication,
    recover_publication, previous_publication,
)


SEARCH_SQL = Path(__file__).with_name('search.sql')
FEEDBACK_KINDS = {'useful', 'missed_case', 'wrong_scope', 'evidence_unavailable', 'no_case'}


def dump(value):
    return json.dumps(value, ensure_ascii=False, default=str)


def digest(content):
    return hashlib.sha256(content).hexdigest()


def version_sha(markdown, manifest):
    return digest((digest(markdown or b'') + digest(manifest or b'')).encode())


def contains_term(text, term):
    if re.fullmatch(r'[a-z0-9._-]+', term):
        return re.search(r'(?<![a-z0-9._-])' + re.escape(term) + r'(?![a-z0-9._-])', text) is not None
    return term in text


def expand_query(terms, taxonomy):
    phrases = {normalize(term) for term in terms if term.strip()}
    exact = set(phrases)
    for text in phrases:
        exact.update(term for term in TOKEN_RE.findall(text) if term.isascii())
    for canonical, aliases in taxonomy.get('synonyms', {}).items():
        group = {normalize(canonical), *(normalize(alias) for alias in aliases)}
        if any(contains_term(text, term) for text in phrases for term in group):
            exact.add(normalize(canonical))
            exact.update(term for term in group if any(contains_term(text, term) for text in phrases))
    tokens = sorted({token for text in phrases | exact for token in tokenize(text)})
    return sorted(exact), ' OR '.join(f'"{token}"' for token in tokens) or '"__kb_no_query__"'


def search_cases(terms=None, environment=None, tags=None, limit=8, include_history=False, *, root=ROOT):
    terms = string_list(terms or [], 'terms')
    tags = string_list(tags or [], 'tags')
    taxonomy = read_taxonomy(root)
    requested = environment or {}
    environment = normalized_environment(requested, taxonomy)
    unchecked = sorted(set(requested) - set(environment))
    if not any((terms, tags, environment)):
        raise ValueError(f'至少提供关键词、标签或可比较的环境条件，未参与匹配的字段：{unchecked}')
    if not 1 <= limit <= 50:
        raise ValueError('limit 应在 1 到 50 之间')
    exact, expression = expand_query(terms, taxonomy)
    id_only = len(terms) == 1 and re.fullmatch(r'(?:inf|case)(?:-[a-z0-9]+)+', normalize(terms[0])) is not None
    params = {
        'exact_terms': dump(exact), 'phrases': dump([normalize(term) for term in terms]), 'fts_query': expression,
        'environment': dump(environment), 'tags': dump([normalize(value) for value in tags]),
        'environment_only': not terms and not tags, 'include_history': include_history, 'limit': limit, 'id_only': id_only,
    }
    database = index_path(root).resolve()
    if not database.is_file():
        raise ValueError('索引尚未生成，请先运行 scripts/build_index.py')
    with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.create_function('contains_term', 2, contains_term, deterministic=True)
        version = db.execute("SELECT value FROM index_meta WHERE key = 'version'").fetchone()[0]
        rows = db.execute(SEARCH_SQL.read_text(encoding='utf-8'), params).fetchall()
    return {
        'query_id': uuid4().hex, 'index_version': version,
        'terms': terms, 'environment': environment, 'requested_environment': requested,
        'unchecked_fields': unchecked, 'tags': tags,
        'candidates': [search_result(row, environment, unchecked) for row in rows],
    }


def get_taxonomy(root=ROOT):
    taxonomy = read_taxonomy(root)
    database = index_path(root).resolve()
    if database.is_file():
        with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as db:
            taxonomy['indexed_environments'] = [
                {'hardware': hardware, 'framework': framework}
                for hardware, framework in db.execute('SELECT DISTINCT hardware, framework FROM cases ORDER BY hardware, framework')
            ]
    return taxonomy


def search_result(row, environment, unchecked):
    recorded = json.loads(row['environment_json'])
    mismatches = {key: recorded[key] for key, value in environment.items() if key in recorded and value != recorded[key]}
    unknown = sorted(set(unchecked) | (environment.keys() - recorded.keys()))
    if mismatches:
        scope = 'reference_only'
    elif unknown or not environment:
        scope = 'needs_verification'
    else:
        scope = 'matches_queried_environment'
    return {
        'case_id': row['id'], 'title': row['title'], 'summary': row['symptom_summary'],
        'status': 'superseded' if row['replaced'] else row['status'], 'assessment': row['assessment'],
        'scope': scope, 'environment': recorded, 'compared_fields': sorted(environment.keys() & recorded.keys()), 'different_fields': mismatches, 'unknown_fields': unknown,
        'workload': json.loads(row['workload_json']), 'file_path': row['file_path'], 'evidence_path': row['evidence_path'],
        'content_sha256': row['content_sha256'], 'score': round(row['score'], 4),
        'matches': {'direct_phrase': bool(row['direct_phrase_hit']), 'exact_terms': row['exact_hits'],
                    'fulltext': row['lexical'] > 0, 'tags': row['tag_hits']},
    }


def read_case(identifier, *, root=ROOT):
    with reader_lock(root, snapshot=True) as before:
        return _read_case_locked(identifier, root, before)


def _read_case_locked(identifier, root, before):
    path = confined_path(root, f'cases/{case_id(identifier)}.md', must_exist=False)
    raw = before[path] if path in before else path.read_bytes()
    if raw is None:
        raise FileNotFoundError(path)
    metadata, _ = parse_case(raw, read_taxonomy(root))
    replacements = []
    database = index_path(root)
    if database.is_file():
        with closing(sqlite3.connect(database.resolve().as_uri() + '?mode=ro', uri=True)) as db:
            replacements = [row[0] for row in db.execute(
                'SELECT case_id FROM case_relations WHERE supersedes_id = ? ORDER BY case_id', (identifier,)
            )]
    manifest = confined_path(root, f"{metadata['evidence_path']}/manifest.json", must_exist=False)
    manifest_bytes = None
    try:
        manifest_bytes = before[manifest] if manifest in before else manifest.read_bytes()
        if manifest_bytes is None:
            raise FileNotFoundError(manifest)
        parsed = json.loads(manifest_bytes)
        evidence = validate_evidence(root, parsed.get('evidence') if isinstance(parsed, dict) else None, require_files=False)
        evidence_issue = None
    except (OSError, ValueError) as exc:
        evidence, evidence_issue = [], str(exc)
    for item in evidence:
        item['available'] = confined_path(root.parent, item['path'], must_exist=False).is_file()
    return {
        'case_id': identifier, 'metadata': metadata, 'markdown': raw.decode('utf-8'),
        'content_sha256': digest(raw), 'replaced_by': replacements, 'evidence': evidence, 'evidence_issue': evidence_issue,
        'version_sha256': version_sha(raw, manifest_bytes),
    }


def select_field(value, field):
    for key in field.split('.'):
        try:
            value = value[int(key)] if isinstance(value, list) else value[key]
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            raise ValueError(f'原件缺少字段: {field}') from exc
    return value


def quantitative_evidence(path, fields, expected_sha=None):
    with path.open('rb') as stream:
        raw = stream.read(2 * 1024 * 1024 + 1)
    if len(raw) > 2 * 1024 * 1024:
        raise ValueError('原件超过 JSON 读取上限，请先从原实验入口提取摘要')
    actual_sha = digest(raw)
    if expected_sha is not None and expected_sha != actual_sha:
        raise ValueError('原件 SHA-256 与登记值不符，请重新复核原件')
    data = json.loads(raw.decode('utf-8'))
    return actual_sha, {key: select_field(data, key) for key in fields}


def pin_quantitative(root, entries, *, require_files):
    for item in entries:
        if item.get('fields'):
            path = confined_path(root.parent, item['path'], must_exist=require_files)
            if path.is_file():
                item['sha256'], _ = quantitative_evidence(path, item['fields'], item.get('sha256'))


def read_evidence(identifier, artifact, field=None, *, root=ROOT):
    case = read_case(identifier, root=root)
    if case['evidence_issue']:
        raise ValueError(case['evidence_issue'])
    for evidence in case['evidence']:
        if evidence['name'] != artifact:
            continue
        path = confined_path(root.parent, evidence['path'])
        if field and field not in evidence.get('fields', []):
            raise ValueError('所选字段未在原件清单登记')
        fields = [field] if field else evidence.get('fields', [])
        if fields:
            sha, values = quantitative_evidence(path, fields, evidence.get('sha256'))
            return {**evidence, 'observed_sha256': sha, 'values': values,
                    'evidence_version': 'verified' if evidence.get('sha256') is not None else 'unverified'}
        with path.open('rb') as stream:
            excerpt = stream.read(8193)
        return {**evidence, 'excerpt': excerpt[:8192].decode('utf-8', errors='replace'), 'truncated': len(excerpt) > 8192}
    raise ValueError(f'案例未登记原件 {artifact}')


def grep_code_or_kb(pattern, scope='kb', revision=None, *, regex=False, root=ROOT, source_root=None):
    if not pattern.strip():
        raise ValueError('请输入报错、配置键或符号')
    if scope == 'kb':
        target, head = root / 'cases', None
    elif scope == 'framework_src':
        configured = source_root or os.environ.get('INFERENCE_KB_SOURCE_ROOT')
        if not configured or not revision:
            raise ValueError('查询框架源码需要登记源码目录并提供 revision')
        target = Path(configured).resolve()
        command = ['git', '-C', str(target)]
        head = subprocess.check_output([*command, 'rev-parse', 'HEAD'], text=True).strip()
        expected = subprocess.check_output([*command, 'rev-parse', '--verify', '--end-of-options', f'{revision}^{{commit}}'], text=True).strip()
        dirty = subprocess.check_output([*command, 'status', '--porcelain', '--untracked-files=normal'], text=True)
        if head != expected or dirty:
            raise ValueError('源码目录须检出指定提交，工作区须为干净快照')
    else:
        raise ValueError('scope 应为 kb 或 framework_src')
    command = ['rg', '-n', '--max-count', '10', '--max-columns', '300', '--max-filesize', '1M']
    if not regex:
        command.append('-F')
    with reader_lock(root) if scope == 'kb' else nullcontext():
        result = subprocess.run(
            [*command, '--', pattern, '.'],
            cwd=target, capture_output=True, text=True, timeout=15,
        )
    if result.returncode not in (0, 1):
        raise ValueError(result.stderr.strip() or 'rg 查询失败')
    return {'scope': scope, 'revision': head, 'root': str(target), 'matches': result.stdout.splitlines()[:30]}


def record_feedback(event, *, root=ROOT):
    if event.get('kind') not in FEEDBACK_KINDS or not isinstance(event.get('query_id'), str) or not event['query_id'].strip():
        raise ValueError('反馈需要 query_id 和有效的 kind')
    receipt = {key: event[key] for key in ('query_id', 'kind', 'environment', 'index_version', 'note') if key in event}
    for key in ('terms', 'tags', 'candidate_ids', 'expected_ids'):
        receipt[key] = string_list(event.get(key, []), key)
    if not isinstance(receipt.get('environment', {}), dict) or not isinstance(receipt.get('note', ''), str):
        raise ValueError('environment 应为对象，note 应为字符串')
    receipt['note'] = receipt.get('note', '')[:500]
    receipt['feedback_id'] = digest(json.dumps(receipt, ensure_ascii=False, sort_keys=True).encode())[:20]
    with writer_lock(root):
        path = root / 'feedback' / 'events.jsonl'
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_file():
            with path.open(encoding='utf-8') as stream:
                for line in stream:
                    if line.strip() and json.loads(line)['feedback_id'] == receipt['feedback_id']:
                        return {**receipt, 'status': 'already_recorded'}
        receipt['recorded_at'] = datetime.now(timezone.utc).isoformat()
        with path.open('a', encoding='utf-8') as stream:
            stream.write(dump(receipt) + '\n')
        return {**receipt, 'status': 'recorded'}


def case_identity(data, sections, evidence):
    references = {(item['run_id'], Path(item['path']).as_posix(), item['kind'], item.get('sha256')) for item in evidence}
    return (data['title'], data['env'], data['workload'], data['assessment'],
            set(data['supersedes']), sections, references)


def evidence_access(entries):
    # read_evidence addresses artifacts by name, then permits only registered fields.
    return {(item['name'], item['run_id'], item['path'], item['kind'], item.get('sha256'), field)
            for item in entries for field in (item.get('fields') or [None])}


def find_equivalent_case(root, directory, data, sections, evidence, taxonomy):
    identity = case_identity(data, sections, evidence)
    requested = evidence_access(evidence)
    needs_update = None
    for path in sorted((root / directory).glob('*.md')):
        if path.stem == data['id']:
            continue
        try:
            raw = path.read_bytes()
            other, other_sections = parse_case(raw, taxonomy)
            if other['id'] != path.stem:
                continue
            manifest_path = (path.with_suffix('.evidence.json') if directory == 'drafts'
                             else root / other['evidence_path'] / 'manifest.json')
            manifest = manifest_path.read_bytes()
            parsed = json.loads(manifest)
            entries = validate_evidence(
                root, parsed.get('evidence') if isinstance(parsed, dict) else None, require_files=False,
            )
        except (OSError, ValueError):
            continue
        if case_identity(other, other_sections, entries) == identity:
            missing = requested - evidence_access(entries)
            receipt = {'case_id': path.stem, 'path': str(path)}
            if directory == 'cases':
                receipt.update(version_sha256=version_sha(raw, manifest), status='already_published')
            else:
                receipt.update(draft_sha256=version_sha(raw, manifest), status='draft')
            differences = {}
            for field in ('terms', 'errors', 'code_symbols', 'subsystems', 'metrics'):
                additions = sorted(set(data[field]) - set(other[field]))
                if additions:
                    differences[field] = additions
            if data['status'] != other['status']:
                differences['status'] = {'existing': other['status'], 'requested': data['status']}
            if not missing and not differences:
                return receipt
            if needs_update is None:
                receipt.update(status='update_required', metadata_changes=differences, missing_evidence=[
                    {'name': name, 'field': field} for name, field in sorted(
                        {(entry[0], entry[-1]) for entry in missing}, key=lambda row: (row[0], row[1] or ''))
                ])
                needs_update = receipt
    return needs_update


def save_case_draft(markdown, evidence=None, expected_sha=None, *, root=ROOT):
    raw = markdown.encode('utf-8')
    taxonomy = read_taxonomy(root)
    data, sections = parse_case(raw, taxonomy)
    identifier = data['id']
    if evidence is not None:
        evidence = [dict(item) for item in validate_evidence(root, evidence, require_files=False)]
        pin_quantitative(root, evidence, require_files=False)
    with writer_lock(root):
        path = root / 'drafts' / f'{identifier}.md'
        previous = path.read_bytes() if path.is_file() else None
        draft_manifest = path.with_suffix('.evidence.json')
        previous_manifest = draft_manifest.read_bytes() if draft_manifest.is_file() else None
        manifest = (dump({'evidence': evidence}) + '\n').encode() if evidence is not None else previous_manifest
        if previous is not None and (previous != raw or previous_manifest != manifest):
            if expected_sha != version_sha(previous, previous_manifest):
                raise ValueError(f'草稿已有不同内容，当前 SHA: {version_sha(previous, previous_manifest)}')
        if manifest is not None:
            entries = evidence if evidence is not None else validate_evidence(
                root, json.loads(manifest)['evidence'], require_files=False,
            )
            existing = find_equivalent_case(root, 'cases', data, sections, entries, taxonomy)
            if existing:
                return existing
            existing = find_equivalent_case(root, 'drafts', data, sections, entries, taxonomy)
            if existing:
                return existing
        if manifest is not None and previous_manifest != manifest:
            write_atomic(draft_manifest, manifest)
        if previous != raw:
            write_atomic(path, raw)
    return {'case_id': identifier, 'draft_sha256': version_sha(raw, manifest), 'path': str(path), 'status': 'draft'}


def publish_case(identifier, expected_sha=None, *, draft_sha256, request_id=None, root=ROOT):
    identifier = case_id(identifier)
    input_sha = digest(dump([identifier, draft_sha256, expected_sha]).encode())
    if request_id is not None and (not isinstance(request_id, str) or not request_id.strip() or len(request_id) > 128):
        raise ValueError('发布请求 ID 应为 1 至 128 字符的非空字符串')
    request_key = input_sha if request_id is None else 'operation:' + request_id
    with writer_lock(root):
        completed = previous_publication(root, request_key)
        if completed:
            original_input = completed.pop('input_sha256')
            if request_id is not None and original_input != input_sha:
                raise ValueError('发布请求 ID 已绑定其他参数，请使用新的请求 ID')
            return {**completed, 'request_id': request_id}
        draft = confined_path(root, f'drafts/{identifier}.md')
        raw = draft.read_bytes()
        taxonomy = read_taxonomy(root)
        data, sections = parse_case(raw, taxonomy)
        if data['id'] != identifier:
            raise ValueError('草稿文件名与案例 ID 不一致')
        current = root / 'cases' / f'{identifier}.md'
        manifest = root / data['evidence_path'] / 'manifest.json'
        draft_manifest = draft.with_suffix('.evidence.json')
        old_md = current.read_bytes() if current.is_file() else None
        old_manifest = manifest.read_bytes() if manifest.is_file() else None
        previous_draft_manifest = draft_manifest.read_bytes() if draft_manifest.is_file() else None
        current_draft_sha = version_sha(raw, previous_draft_manifest)
        if draft_sha256 != current_draft_sha:
            evidence_location = str(draft_manifest) if previous_draft_manifest is not None else '草稿未登记'
            raise ValueError(
                f'草稿版本冲突。正文：{draft}；草稿证据清单：{evidence_location}；'
                f'当前 draft_sha256：{current_draft_sha}。请核对内容后再发布。'
            )
        new_manifest = previous_draft_manifest if previous_draft_manifest is not None else old_manifest
        if new_manifest is None:
            raise ValueError('发布前需登记可读的实验原件')
        entries = validate_evidence(root, json.loads(new_manifest)['evidence'])
        missing_hash = any(item.get('fields') and item.get('sha256') is None for item in entries)
        pin_quantitative(root, entries, require_files=True)
        if missing_hash:
            new_manifest = (dump({'evidence': entries}) + '\n').encode()
            write_atomic(draft_manifest, new_manifest)
            return {'status': 'review_required', 'case_id': identifier,
                    'draft_sha256': version_sha(raw, new_manifest), 'path': str(draft),
                    'manifest_path': str(draft_manifest), 'evidence': entries}
        version = version_sha(raw, new_manifest)
        publication = (request_key, identifier, version, input_sha)
        unchanged = old_md == raw and old_manifest == new_manifest
        if old_md is not None and not unchanged and expected_sha != version_sha(old_md, old_manifest):
            raise ValueError('正式条目已有不同版本，请读取当前 SHA 后再更新')
        if unchanged:
            if previous_draft_manifest != new_manifest:
                write_atomic(draft_manifest, new_manifest)
            return {'case_id': identifier, 'status': 'already_published', 'request_id': request_id, 'version_sha256': version,
                    **build_locked(root, publication=publication)}
        existing = find_equivalent_case(root, 'cases', data, sections, entries, taxonomy)
        if existing:
            if existing['status'] == 'update_required':
                return existing
            return {**existing, 'request_id': request_id, **build_locked(root, publication=(request_key, existing['case_id'], existing['version_sha256'], input_sha))}
        begin_publication(root, identifier, request_key, old_md, old_manifest, previous_draft_manifest)
        try:
            if previous_draft_manifest != new_manifest:
                write_atomic(draft_manifest, new_manifest)
            write_atomic(manifest, new_manifest)
            write_atomic(current, raw)
            index = build_locked(root, publication=publication)
        except Exception:
            recover_publication(root)
            raise
        finish_publication(root)
        return {'case_id': identifier, 'status': 'published', 'request_id': request_id, 'version_sha256': version, **index}


def main():
    parser = argparse.ArgumentParser(description='浏览、查询和维护项目的推理经验库')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('build')
    commands.add_parser('taxonomy')
    search = commands.add_parser('search')
    search.add_argument('--term', action='append', default=[])
    search.add_argument('--tag', action='append', default=[])
    search.add_argument('--limit', type=int, default=8)
    search.add_argument('--include-history', action='store_true')
    for field in ENV_FIELDS:
        search.add_argument('--' + field.replace('_', '-'))
    commands.add_parser('read').add_argument('case_id')
    evidence = commands.add_parser('evidence')
    evidence.add_argument('case_id')
    evidence.add_argument('artifact')
    evidence.add_argument('--field')
    grep = commands.add_parser('grep')
    grep.add_argument('pattern')
    grep.add_argument('--scope', choices=['kb', 'framework_src'], default='kb')
    grep.add_argument('--revision')
    grep.add_argument('--source-root')
    grep.add_argument('--regex', action='store_true')
    commands.add_parser('feedback').add_argument('json_file', type=Path)
    draft = commands.add_parser('draft')
    draft.add_argument('markdown_file', type=Path)
    draft.add_argument('--manifest', type=Path)
    draft.add_argument('--expected-sha')
    publish = commands.add_parser('publish')
    publish.add_argument('case_id')
    publish.add_argument('--expected-sha')
    publish.add_argument('--request-id', help='每次新发布使用新 ID，重试使用同一 ID')
    publish.add_argument('--draft-sha256', required=True, help='已复核的草稿版本')
    args = parser.parse_args()
    try:
        if args.command == 'build':
            result = build_index()
        elif args.command == 'taxonomy':
            result = get_taxonomy()
        elif args.command == 'search':
            environment = {field: getattr(args, field) for field in ENV_FIELDS if getattr(args, field) is not None}
            result = search_cases(args.term, environment, args.tag, args.limit, args.include_history)
        elif args.command == 'read':
            result = read_case(args.case_id)
        elif args.command == 'evidence':
            result = read_evidence(args.case_id, args.artifact, args.field)
        elif args.command == 'grep':
            result = grep_code_or_kb(args.pattern, args.scope, args.revision, source_root=args.source_root, regex=args.regex)
        elif args.command == 'feedback':
            result = record_feedback(json.loads(args.json_file.read_text(encoding='utf-8')))
        elif args.command == 'draft':
            evidence_data = json.loads(args.manifest.read_text(encoding='utf-8'))['evidence'] if args.manifest else None
            result = save_case_draft(args.markdown_file.read_text(encoding='utf-8'), evidence_data, args.expected_sha)
        else:
            result = publish_case(args.case_id, args.expected_sha, draft_sha256=args.draft_sha256, request_id=args.request_id)
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError) as exc:
        parser.exit(1, f'知识库: {exc}\n')
    print(json.dumps(result, ensure_ascii=False, indent=2, default=str))


if __name__ == '__main__':
    main()
