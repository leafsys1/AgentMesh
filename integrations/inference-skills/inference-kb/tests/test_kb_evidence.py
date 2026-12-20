import asyncio
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from shutil import copy2, copytree

SKILL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL / 'scripts'))
import kb
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from build_index import build_index, index_path, parse_case, read_taxonomy


class LocalCases(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())) / 'inference-kb'
        self.root.mkdir()
        copy2(SKILL / 'taxonomy.yaml', self.root)
        self.example = self.root / 'examples/synthetic'
        copytree(SKILL / 'examples/synthetic', self.example)
        self.case = 'CASE-DEMO-KV-QUEUE'
        self.markdown = (self.example / (self.case + '.md')).read_text()
        self.evidence = json.loads((self.example / 'manifest.json').read_text())['evidence']
        self.bundled_hash = self.evidence[0].pop('sha256')
        receipt = kb.save_case_draft(self.markdown, self.evidence, root=self.root)
        kb.publish_case(self.case, draft_sha256=receipt['draft_sha256'], root=self.root)

    def test_unknown_query_fields_and_crlf(self):
        raw = self.markdown.encode()
        self.assertEqual(parse_case(raw, read_taxonomy(self.root)), parse_case(raw.replace(b'\n',b'\r\n'), read_taxonomy(self.root)))
        conditions = {'framework':'SGLang', 'input_tokens':262144, 'kv_offload':False}
        result = kb.search_cases(['首字慢'],conditions,root=self.root)
        self.assertEqual(result['requested_environment'], conditions)
        first = result['candidates'][0]
        self.assertEqual(first['scope'], 'needs_verification')
        self.assertEqual(first['compared_fields'], ['framework'])
        self.assertEqual(first['unknown_fields'], ['input_tokens','kv_offload'])

    def test_hard_constraint_before_limit(self):
        for i in range(10):
            identifier = f'CASE-CROSS-{i}'
            text = self.markdown.replace(self.case,identifier).replace('framework: sglang','framework: other')
            text = text.replace('terms: [','terms: [等待缓慢, ')
            receipt = kb.save_case_draft(text.replace('构造的时间线里',f'第 {i} 个场景里'), self.evidence, root=self.root)
            kb.publish_case(identifier,draft_sha256=receipt['draft_sha256'],root=self.root)
        result = kb.search_cases(['等待缓慢','等待'],{'framework':'sglang'},root=self.root)
        self.assertIn(self.case,[r['case_id'] for r in result['candidates']])
        self.assertEqual(len(result['candidates']),8)
        self.assertIn('reference_only',[r['scope'] for r in result['candidates']])

    def test_source_replacement_and_legacy_manifest(self):
        def read():
            return kb.read_evidence(self.case,'timing','ttft_ms',root=self.root)
        self.assertEqual(read()['evidence_version'],'verified')
        path = self.example / 'timing.json'
        data = json.loads(path.read_text())
        data['ttft_ms'] = 120
        path.write_text(json.dumps(data))
        build_index(self.root)
        with self.assertRaisesRegex(ValueError,'SHA-256'):
            read()
        manifest = self.root / 'artifacts' / self.case / 'manifest.json'
        manifest.write_text(json.dumps({'evidence': self.evidence}))
        self.assertEqual(read()['evidence_version'],'unverified')

    def test_installed_fixture_and_null_legacy_digest(self):
        path = self.root / 'artifacts' / self.case / 'manifest.json'
        manifest = json.loads((self.example / 'manifest.json').read_text())
        path.write_text(json.dumps(manifest))
        proof = kb.read_evidence(self.case, 'timing', root=self.root)
        self.assertEqual((proof['observed_sha256'], proof['evidence_version']), (self.bundled_hash, 'verified'))
        manifest['evidence'][0]['sha256'] = None
        path.write_text(json.dumps(manifest))
        self.assertEqual(kb.read_evidence(self.case, 'timing', root=self.root)['evidence_version'], 'unverified')

    def test_late_artifact_retry_and_subsequent_edit(self):
        for suffix, optional_hash in [('NULL', {'sha256': None}), ('ABSENT', {})]:
            with self.subTest(suffix=suffix):
                case = 'CASE-LATE-' + suffix
                text = self.markdown.replace(self.case, case).replace('合成样例｜', suffix + '｜')
                artifact = self.example / (suffix + '.json')
                entry = {**self.evidence[0], **optional_hash, 'path': str(artifact.relative_to(self.root.parent))}
                receipt = kb.save_case_draft(text, [entry], root=self.root)
                copy2(self.example / 'timing.json', artifact)
                prepared = kb.publish_case(case, draft_sha256=receipt['draft_sha256'], root=self.root)
                self.assertEqual(prepared['status'], 'review_required')
                self.assertEqual(prepared['evidence'][0]['sha256'], self.bundled_hash)
                self.assertFalse((self.root / 'cases' / (case + '.md')).exists())
                accepted = kb.publish_case(case, draft_sha256=prepared['draft_sha256'], root=self.root)
                self.assertEqual(accepted['status'], 'published')
                published = kb.read_case(case, root=self.root)['version_sha256']
                retry = kb.save_case_draft(text, [entry], root=self.root)
                self.assertEqual(retry['draft_sha256'], published)
                self.assertEqual(kb.publish_case(case, draft_sha256=retry['draft_sha256'], root=self.root)['status'], 'already_published')
                revised = text + '\n补充验证范围。\n'
                with self.assertRaises(ValueError):
                    kb.save_case_draft(revised, [entry], expected_sha='stale', root=self.root)
                edited = kb.save_case_draft(revised, [entry], expected_sha=published, root=self.root)
                kb.publish_case(case, expected_sha=published, draft_sha256=edited['draft_sha256'], root=self.root)
                proof = kb.read_evidence(case, 'timing', root=self.root)
                self.assertEqual(proof['observed_sha256'], self.bundled_hash)
                self.assertEqual(proof['evidence_version'], 'verified')
                artifact.write_text('{"ttft_ms":120}')
                with self.assertRaisesRegex(ValueError, 'SHA-256'):
                    kb.read_evidence(case, 'timing', root=self.root)

    def test_cli_and_stdio_mcp_single_environment(self):
        scripts = self.root / 'scripts'
        copytree(SKILL / 'scripts', scripts)
        output = subprocess.check_output([sys.executable, str(scripts / 'kb.py'), 'search',
                                          '--term', '首字慢', '--framework', 'SGLang'], text=True)
        cli = json.loads(output)

        async def mcp_query():
            params = StdioServerParameters(command=sys.executable, args=[str(scripts / 'kb_mcp_server.py')])
            async with stdio_client(params) as (reader, writer):
                async with ClientSession(reader, writer) as session:
                    await session.initialize()
                    reply = await session.call_tool('search_cases', {'terms': ['首字慢'],
                                                                     'environment': {'framework': 'SGLang'}})
                    self.assertFalse(reply.isError)
                    return reply.structuredContent or json.loads(reply.content[0].text)

        mcp = asyncio.run(mcp_query())
        for receipt in (cli, mcp):
            self.assertEqual(receipt['requested_environment'], {'framework': 'SGLang'})
            self.assertEqual(receipt['unchecked_fields'], [])
            self.assertEqual(receipt['candidates'][0]['scope'], 'matches_queried_environment')
        self.assertEqual(cli['candidates'], mcp['candidates'])

    def test_only_reviewed_draft_can_publish(self):
        identifier = 'CASE-REVIEWED-VERSION'
        first = self.markdown.replace(self.case, identifier).replace('构造的时间线', '新的时间线')
        def save(text, **kwargs):
            return kb.save_case_draft(text, self.evidence, root=self.root, **kwargs)['draft_sha256']
        def publish(version, **kwargs):
            return kb.publish_case(identifier, draft_sha256=version, root=self.root, **kwargs)
        a = save(first)
        b = save(first + '\nB\n', expected_sha=a)
        index_before = index_path(self.root).read_bytes()
        with self.assertRaisesRegex(ValueError, '草稿版本冲突') as conflict:
            publish(a)
        draft_path = self.root / 'drafts' / (identifier + '.md')
        for locator in (draft_path, draft_path.with_suffix('.evidence.json'), b):
            self.assertIn(str(locator), str(conflict.exception))
        self.assertEqual(index_path(self.root).read_bytes(), index_before)
        self.assertFalse((self.root / 'cases' / (identifier + '.md')).exists())
        publish(b)
        c = save(first + '\nC\n', expected_sha=b)
        d = save(first + '\nD\n', expected_sha=c)
        with self.assertRaisesRegex(ValueError, '草稿版本冲突'):
            publish(c, expected_sha=b)
        self.assertEqual(kb.read_case(identifier, root=self.root)['version_sha256'], b)
        updated_index = index_path(self.root).read_bytes()
        with self.assertRaisesRegex(ValueError, '正式条目已有不同版本'):
            publish(d, expected_sha=a)
        self.assertEqual(index_path(self.root).read_bytes(), updated_index)
        self.assertEqual(kb.read_case(identifier, root=self.root)['version_sha256'], b)
        publish(d, expected_sha=b)

    def test_duplicate_must_cover_requested_readable_fields(self):
        identifier = 'CASE-TEST-FIELDS'
        text = self.markdown.replace(self.case, identifier).replace('构造的时间线', '字段检查')
        alias = text.replace(identifier, 'CASE-OTHER-FIELDS')
        narrow = [{**self.evidence[0], 'fields': ['ttft_ms']}]
        draft = kb.save_case_draft(text, narrow, root=self.root)
        kb.publish_case(identifier, draft_sha256=draft['draft_sha256'], root=self.root)
        for entry, missing in [
            ({**narrow[0], 'fields': ['ttft_ms', 'queue_ms']}, [{'name':'timing', 'field':'queue_ms'}]),
            ({**narrow[0], 'name':'alt'}, [{'name':'alt', 'field':'ttft_ms'}]),
        ]:
            result = kb.save_case_draft(alias, [entry], root=self.root)
            self.assertEqual(result['status'], 'update_required')
            self.assertEqual(result['case_id'], identifier)
            self.assertEqual(result['missing_evidence'], missing)
        version = kb.read_case(identifier, root=self.root)['version_sha256']
        update = kb.save_case_draft(text, self.evidence, expected_sha=version, root=self.root)
        kb.publish_case(identifier, expected_sha=version, draft_sha256=update['draft_sha256'], root=self.root)
        two_fields = [{**narrow[0], 'fields': ['ttft_ms','queue_ms']}]
        replay = kb.save_case_draft(alias, two_fields, root=self.root)
        self.assertEqual((replay['status'], replay['case_id']), ('already_published', identifier))
        for field, value in [('ttft_ms',12), ('queue_ms',8)]:
            self.assertEqual(kb.read_evidence(replay['case_id'],'timing',field,root=self.root)['values'][field],value)
        alias_id = 'CASE-OTHER-FIELDS'
        self.assertFalse((self.root / 'cases' / (alias_id + '.md')).exists())
        self.assertFalse((self.root / 'drafts' / (alias_id + '.md')).exists())
        self.assertEqual(kb.save_case_draft(alias, narrow, root=self.root)['status'], 'already_published')
        self.assertEqual(kb.read_evidence(identifier,'timing','queue_ms',root=self.root)['values']['queue_ms'],8)

    def test_duplicate_coverage_at_draft_and_final_publication(self):
        identifier = 'CASE-DRAFT-COVERAGE'
        alias_id = 'CASE-PENDING-ALIAS'
        text = self.markdown.replace(self.case, identifier).replace('构造的时间线', '待审时间线')
        alias = text.replace(identifier, alias_id)
        narrow = [{**self.evidence[0], 'fields': ['ttft_ms']}]
        original = kb.save_case_draft(text, narrow, root=self.root)
        conflict = kb.save_case_draft(alias, self.evidence, root=self.root)
        self.assertEqual(conflict['status'], 'update_required')
        self.assertEqual(conflict['case_id'], identifier)
        self.assertEqual(conflict['draft_sha256'], original['draft_sha256'])
        kb.publish_case(identifier, draft_sha256=original['draft_sha256'], root=self.root)

        # Simulate an already staged alias from an earlier import, bypassing save-time dedup.
        staged = self.root / 'drafts' / (alias_id + '.md')
        staged.write_bytes(alias.encode())
        manifest = (self.example / 'manifest.json').read_bytes()
        staged.with_suffix('.evidence.json').write_bytes(manifest)
        result = kb.publish_case(alias_id, draft_sha256=kb.version_sha(alias.encode(),manifest), root=self.root)
        self.assertEqual(result['status'], 'update_required')
        self.assertEqual(result['case_id'], identifier)
        self.assertEqual(result['version_sha256'], kb.read_case(identifier,root=self.root)['version_sha256'])
        self.assertFalse((self.root / 'cases' / staged.name).exists())

    def test_replay_identifies_previous_commit_after_archival_and_new_publication(self):
        name = self.case + '.md'
        first_sha = kb.read_case(self.case, root=self.root)['version_sha256']
        artifact = self.example / 'timing.json'
        original_bytes = artifact.read_bytes()
        artifact.unlink()
        index_before = index_path(self.root).read_bytes()
        replay = kb.publish_case(self.case, draft_sha256=first_sha, root=self.root)
        self.assertEqual((replay['status'], replay['version_sha256']), ('already_published', first_sha))
        self.assertEqual(index_path(self.root).read_bytes(), index_before)
        artifact.write_bytes(original_bytes)
        changed = kb.save_case_draft(self.markdown + '\n更新。', self.evidence, expected_sha=first_sha, root=self.root)
        second = kb.publish_case(self.case, draft_sha256=changed['draft_sha256'], expected_sha=first_sha, root=self.root)
        build_index(self.root)
        snapshot = [(p,p.read_bytes()) for p in (self.root/'cases'/name,
                    self.root/'artifacts'/self.case/'manifest.json',index_path(self.root))]
        self.assertNotEqual(first_sha, second['version_sha256'])
        self.assertEqual(kb.publish_case(self.case,draft_sha256=first_sha,root=self.root)['version_sha256'],first_sha)
        with self.assertRaisesRegex(ValueError,'草稿版本冲突'):
            kb.publish_case(self.case,draft_sha256=first_sha,expected_sha='never-committed',root=self.root)
        for path, raw in snapshot:
            self.assertEqual(path.read_bytes(), raw)

    def test_late_evidence_changes_before_review(self):
        for has_expected in (False,True):
            identifier = 'CASE-PIN-' + str(has_expected).upper()
            text = self.markdown.replace(self.case,identifier).replace('构造的时间线',identifier)
            artifact = self.example / (identifier + '.json')
            entry = {**self.evidence[0], 'path': str(artifact.relative_to(self.root.parent))}
            if has_expected:
                entry['sha256'] = self.bundled_hash
            draft = kb.save_case_draft(text,[entry],root=self.root)
            index_before = index_path(self.root).read_bytes()
            artifact.write_text('{"ttft_ms":120,"queue_ms":8,"admitted_to_first_token_ms":4}')
            if has_expected:
                with self.assertRaisesRegex(ValueError,'SHA-256'):
                    kb.publish_case(identifier,draft_sha256=draft['draft_sha256'],root=self.root)
            else:
                bound = kb.publish_case(identifier,draft_sha256=draft['draft_sha256'],root=self.root)
                self.assertEqual(bound['status'],'review_required')
                self.assertNotEqual(bound['evidence'][0]['sha256'],self.bundled_hash)
            self.assertEqual(index_path(self.root).read_bytes(),index_before)
            self.assertFalse((self.root/'cases'/(identifier+'.md')).exists())
            copy2(self.example/'timing.json',artifact)
            if has_expected:
                result = kb.publish_case(identifier,draft_sha256=draft['draft_sha256'],root=self.root)
                self.assertEqual(result['version_sha256'],draft['draft_sha256'])
            else:
                with self.assertRaisesRegex(ValueError,'SHA-256'):
                    kb.publish_case(identifier,draft_sha256=bound['draft_sha256'],root=self.root)
                self.assertEqual(index_path(self.root).read_bytes(),index_before)

    def test_new_term_and_status_require_canonical_update(self):
        old = kb.read_case(self.case,root=self.root)['version_sha256']
        deprecated = self.markdown.replace('status: active','status: deprecated')
        draft = kb.save_case_draft(deprecated,self.evidence,expected_sha=old,root=self.root)
        receipt = kb.publish_case(self.case,draft_sha256=draft['draft_sha256'],expected_sha=old,root=self.root)
        keyword = 'unique_phase_lookup'
        revised = self.markdown.replace('terms: [','terms: [' + keyword + ', ')
        alias = revised.replace(self.case,'CASE-ALIAS-TERM')
        result = kb.save_case_draft(alias,self.evidence,root=self.root)
        self.assertEqual(result['case_id'],self.case)
        self.assertEqual(result['status'],'update_required')
        self.assertEqual(result['metadata_changes'],{'terms':[keyword],'status':{'existing':'deprecated','requested':'active'}})
        version = receipt['version_sha256']
        updated = kb.save_case_draft(revised,self.evidence,expected_sha=version,root=self.root)
        kb.publish_case(self.case,draft_sha256=updated['draft_sha256'],expected_sha=version,root=self.root)
        self.assertEqual(kb.search_cases([keyword],root=self.root)['candidates'][0]['case_id'],self.case)
        self.assertEqual(kb.save_case_draft(alias,self.evidence,root=self.root)['status'],'already_published')

    def test_replay_and_republish_same_bytes_after_rollback(self):
        v1 = kb.read_case(self.case, root=self.root)['version_sha256']
        revised = self.markdown + '\nV2\n'
        v2 = kb.save_case_draft(revised, self.evidence, expected_sha=v1, root=self.root)['draft_sha256']

        def publish(draft, previous, request):
            return kb.publish_case(self.case, expected_sha=previous, draft_sha256=draft,
                                   request_id=request, root=self.root)

        first = publish(v2, v1, 'op-forward')
        self.assertEqual(first['version_sha256'], v2)
        kb.save_case_draft(self.markdown, self.evidence, expected_sha=v2, root=self.root)
        publish(v1, v2, 'op-rollback')
        kb.save_case_draft(revised, self.evidence, expected_sha=v1, root=self.root)
        build_index(self.root)
        receipt = publish(v2, v1, 'op-forward')
        self.assertEqual((receipt['status'], receipt['version_sha256']), ('already_published', v2))
        with self.assertRaisesRegex(ValueError, '其他参数'):
            publish(v1, v2, 'op-forward')
        self.assertEqual(kb.read_case(self.case, root=self.root)['version_sha256'], v1)
        again = publish(v2, v1, 'op-forward-again')
        self.assertEqual((again['status'], again['version_sha256']), ('published', v2))
        self.assertEqual(kb.read_case(self.case, root=self.root)['version_sha256'], v2)

    def test_previous_schema_keeps_legacy_receipts(self):
        import sqlite3
        from contextlib import closing
        # Reproduce the five-column receipt table from the previous release.
        database = index_path(self.root)
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('ALTER TABLE publication_receipts RENAME TO new_receipts')
            db.execute('CREATE TABLE publication_receipts AS SELECT request_key, case_id, '
                       'version_sha256, index_version, case_count FROM new_receipts')
            db.execute('DROP TABLE new_receipts')
        version = kb.read_case(self.case,root=self.root)['version_sha256']
        for rebuild in (False,True):
            if rebuild:
                build_index(self.root)
            receipt = kb.publish_case(self.case,draft_sha256=version,root=self.root)
            self.assertEqual((receipt['status'],receipt['version_sha256']),('already_published',version))
