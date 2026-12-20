import fcntl
import json
import multiprocessing
from pathlib import Path
import sys
import tempfile
import unittest
from shutil import copy2, copytree
from unittest.mock import patch

SKILL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL / 'scripts'))
import kb
from build_index import index_path


def publish_at_barrier(root, case, reviewed, previous, replaced, resume, rollback):
    write = kb.write_atomic
    manifest = root / 'artifacts' / case / 'manifest.json'

    def pause_after_manifest(path, content):
        write(path, content)
        if path == manifest and not replaced.is_set():
            replaced.set()
            if not resume.wait(15):
                raise TimeoutError('writer barrier')
            if rollback:
                raise OSError('injected publication failure')

    with patch.object(kb, 'write_atomic', side_effect=pause_after_manifest):
        try:
            kb.publish_case(case, draft_sha256=reviewed, expected_sha=previous, root=root)
        except OSError as exc:
            if not rollback or str(exc) != 'injected publication failure':
                raise


def read_at_barrier(root, case, blocked, result):
    flock = fcntl.flock

    def observe_shared_lock(fd, operation):
        if operation == fcntl.LOCK_SH:
            try:
                flock(fd, operation | fcntl.LOCK_NB)
            except BlockingIOError:
                blocked.set()
        return flock(fd, operation)

    with patch.object(fcntl, 'flock', side_effect=observe_shared_lock):
        result.put(kb.read_case(case, root=root))


class PublishedSnapshotTests(unittest.TestCase):
    def test_reader_sees_committed_pair_on_success_and_rollback(self):
        processes = multiprocessing.get_context('spawn')
        for rollback in (True, False):
            with self.subTest(rollback=rollback), tempfile.TemporaryDirectory() as work:
                root = Path(work) / 'inference-kb'
                example = root / 'examples/synthetic'
                copytree(SKILL / 'examples/synthetic', example)
                copy2(SKILL / 'taxonomy.yaml', root)
                case = 'CASE-DEMO-KV-QUEUE'
                text = (example / (case + '.md')).read_text()
                evidence = json.loads((example / 'manifest.json').read_text())['evidence']
                narrow = [{**evidence[0], 'fields':['ttft_ms']}]
                old = kb.save_case_draft(text, narrow, root=root)['draft_sha256']
                kb.publish_case(case, draft_sha256=old, root=root)
                edited = text + '\n新增分段。\n'
                new = kb.save_case_draft(edited, evidence, expected_sha=old, root=root)['draft_sha256']
                replaced, resume, blocked = (processes.Event() for _ in range(3))
                queue = processes.Queue()
                writer = processes.Process(target=publish_at_barrier,
                    args=(root,case,new,old,replaced,resume,rollback))
                reader = processes.Process(target=read_at_barrier,args=(root,case,blocked,queue))
                writer.start()
                try:
                    self.assertTrue(replaced.wait(10))
                    reader.start()
                    self.assertTrue(blocked.wait(10), 'reader must wait during partial publication')
                finally:
                    resume.set()
                    writer.join(15)
                    if reader.pid:
                        reader.join(15)
                self.assertEqual((writer.exitcode, reader.exitcode), (0,0))
                observed = queue.get(timeout=5)
                queue.close()
                expected_fields = narrow if rollback else evidence
                self.assertEqual(observed['markdown'], text if rollback else edited)
                self.assertEqual(observed['evidence'][0]['fields'],expected_fields[0]['fields'])
                self.assertEqual(observed['version_sha256'], old if rollback else new)
                manifest_bytes = (root/'artifacts'/case/'manifest.json').read_bytes()
                self.assertEqual(kb.version_sha(observed['markdown'].encode(),manifest_bytes),observed['version_sha256'])
                if not rollback:
                    before = index_path(root).read_bytes()
                    with self.assertRaises(ValueError):
                        kb.save_case_draft(text+'\n旧读者编辑。',narrow,expected_sha=old,root=root)
                    self.assertEqual(index_path(root).read_bytes(),before)


def exit_during_publish(root, case, draft, previous, boundary):
    import os
    write = kb.write_atomic

    def exit_after_write(path, content):
        write(path, content)
        if path == root / 'artifacts' / case / 'manifest.json':
            os._exit(73)

    hook = (patch.object(kb, 'write_atomic', side_effect=exit_after_write) if boundary == 'manifest'
            else patch.object(kb, 'finish_publication', side_effect=lambda _: os._exit(73)))
    with hook:
        kb.publish_case(case, draft_sha256=draft, expected_sha=previous, request_id='update', root=root)


def observe_committed(root, case, result):
    row = kb.read_case(case, root=root)
    hit = kb.search_cases([case], root=root)['candidates'][0]
    result.put((row['markdown'],row['evidence'][0]['fields'],row['version_sha256'],hit['content_sha256']))


def retry_interrupted(root, case, draft, previous, result):
    result.put(kb.publish_case(case, draft_sha256=draft, expected_sha=previous,
                               request_id='update', root=root))


class HardExitTests(unittest.TestCase):
    def test_restart_before_and_after_index_commit(self):
        import hashlib
        ctx = multiprocessing.get_context('spawn')
        for boundary in ('manifest', 'index'):
            with self.subTest(boundary=boundary), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp) / 'inference-kb'
                example = root / 'examples/synthetic'
                copytree(SKILL / 'examples/synthetic', example)
                copy2(SKILL / 'taxonomy.yaml', root)
                case = 'CASE-DEMO-KV-QUEUE'
                text = (example / (case + '.md')).read_text()
                evidence = json.loads((example / 'manifest.json').read_text())['evidence']
                narrow = [{**evidence[0], 'fields':['ttft_ms']}]
                old = kb.save_case_draft(text, narrow, root=root)['draft_sha256']
                kb.publish_case(case, draft_sha256=old, root=root)
                edited = text + '\nV2\n'
                new = kb.save_case_draft(edited,evidence,expected_sha=old,root=root)['draft_sha256']
                worker = ctx.Process(target=exit_during_publish,args=(root,case,new,old,boundary))
                worker.start()
                worker.join(15)
                self.assertEqual(worker.exitcode,73)
                queue = ctx.Queue()
                reader = ctx.Process(target=observe_committed,args=(root,case,queue))
                reader.start()
                reader.join(15)
                self.assertEqual(reader.exitcode,0)
                expected = ((text,narrow,old) if boundary=='manifest' else (edited,evidence,new))
                body, entries, version = expected
                self.assertEqual(queue.get(timeout=5),(body,entries[0]['fields'],version,
                                                       hashlib.sha256(body.encode()).hexdigest()))
                retry = ctx.Process(target=retry_interrupted,args=(root,case,new,old,queue))
                retry.start()
                retry.join(15)
                self.assertEqual(retry.exitcode,0)
                receipt = queue.get(timeout=5)
                self.assertEqual(receipt['status'],'published' if boundary=='manifest' else 'already_published')
                self.assertEqual(receipt['version_sha256'],new)
                self.assertEqual(kb.read_case(case,root=root)['version_sha256'],new)
                self.assertFalse(index_path(root).with_name('pending-publication.json').exists())
                queue.close()
