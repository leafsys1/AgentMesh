import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch



sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import agentmesh_shared as shared


FOLDER_ID = '00000000-0000-4000-8000-000000000010'
DOCUMENT_ID = '00000000-0000-4000-8000-000000000011'
ITEM = {'id': DOCUMENT_ID, 'standalone':True, 'index_state':'pending', 'state': 'published', 'group_name': '部门全员', 'task_id': None,
        'folder_id': FOLDER_ID, 'title': '合成测试', 'body': '# 共享案例验收'}


class VisibilityTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_independent_department_published_markdown_is_readable(self):
        for overrides in ({}, {'task_id': 'private-task'}, {'state': 'draft'}, {'group_name': '仅自己'},
                          {'folder_id': 'another-folder'}):
            with self.subTest(overrides=overrides), patch.object(shared, 'call_agentmesh', new_callable=AsyncMock) as call:
                call.return_value = {'data': {'item': {**ITEM, **overrides}}}
                if overrides:
                    with self.assertRaises(shared.IntegrationError):
                        await shared.read_shared(None, FOLDER_ID, DOCUMENT_ID)
                else:
                    self.assertEqual(await shared.read_shared(None, FOLDER_ID, DOCUMENT_ID), ITEM)

    async def test_known_uuid_only_reads_tree_and_document(self):
        tree = {'data': {'folders': [{'id': FOLDER_ID, 'name': shared.FOLDER, 'parent_id': None}]}}
        with patch.object(shared, 'call_agentmesh', new_callable=AsyncMock) as call:
            call.side_effect = [tree, {'data': {'item': ITEM}}]
            item = await shared.read_known_case(None, shared.FOLDER, DOCUMENT_ID)
            self.assertEqual(item, ITEM)
            self.assertEqual([c.args[2] for c in call.await_args_list], [{}, {'knowledge_id': DOCUMENT_ID}])

    def test_folder_fallback_matches_mixed_query(self):
        other_id = '00000000-0000-4000-8000-000000000012'
        allowed = {DOCUMENT_ID: {'title': 'SGLang 主存缓存回迁', 'body': '检查队列'},
                   other_id: {'title': 'GPU 通信调试', 'body': '跨机 RDMA'}}
        self.assertEqual(shared.folder_keyword_ids(allowed, 'SGLang 回迁延迟'), [DOCUMENT_ID])


class FolderSearchTests(unittest.IsolatedAsyncioTestCase):
    async def test_default_library_reads_all_pages_in_subtree(self):
        child = '00000000-0000-4000-8000-000000000020'
        grandchild = '00000000-0000-4000-8000-000000000030'
        outside = '00000000-0000-4000-8000-000000000040'
        folders = [
            {'id': grandchild, 'parent_id': child, 'name': '结果'},
            {'id': outside, 'parent_id': None, 'name': '其他目录'},
            {'id': FOLDER_ID, 'parent_id': None, 'name': shared.FOLDER},
            {'id': child, 'parent_id': FOLDER_ID, 'name': 'Inference-Foundry'},
        ]
        pages = {
            (): {'folders': folders},
            (FOLDER_ID, None): {'items': [], 'next_cursor': DOCUMENT_ID},
            (FOLDER_ID, DOCUMENT_ID): {'items': [ITEM]},
            (child, None): {'items': [{'id': 'child-item', 'folder_id': child, 'standalone': True}]},
            (grandchild, None): {'items': [
                {'id': 'result-item', 'folder_id': grandchild, 'standalone': True},
                {'id': 'task-item', 'folder_id': grandchild, 'standalone': False},
                {'id': 'outside-item', 'folder_id': outside, 'standalone': True},
            ]},
            (outside, None): {'items': [{'id': 'outside-item', 'folder_id': outside, 'standalone': True}]},
        }

        async def respond(_session, tool, args):
            self.assertEqual(tool, 'knowledge_browse')
            key = (args['folder_id'], args.get('before')) if args else ()
            return {'data': pages[key]}

        with patch.object(shared, 'call_agentmesh', side_effect=respond):
            scope, items = await shared.library_items(None, shared.FOLDER)
            self.assertEqual(scope, [FOLDER_ID, child, grandchild])
            self.assertEqual(set(items), {DOCUMENT_ID, 'child-item', 'result-item'})
            explicit_scope, explicit_items = await shared.library_items(None, '其他目录')
            self.assertEqual(explicit_scope, [outside])
            self.assertEqual(set(explicit_items), {'outside-item'})

    async def test_search_combines_keywords_and_semantics_with_actual_folder_on_readback(self):
        child = '00000000-0000-4000-8000-000000000020'
        child_item = {**ITEM, 'id': 'child-item', 'folder_id': child, 'title': '950DT 性能窗口'}
        allowed = {DOCUMENT_ID: ITEM, child_item['id']: child_item}
        calls = []

        async def respond(_session, tool, args):
            calls.append((tool, args))
            if tool == 'knowledge_browse':
                return {'data': {'item': allowed[args['knowledge_id']]}}
            folder_id = args['folder_id']
            if tool == 'org_knowledge_search':
                items = [child_item, {'id': 'unrelated'}] if folder_id == child else []
                return {'request_id': f'keyword-{folder_id}', 'data': {'items': items}}
            self.assertEqual(tool, 'org_memory_recall')
            items = [ITEM, child_item] if folder_id == FOLDER_ID else [child_item]
            return {'request_id': f'semantic-{folder_id}',
                    'data': {'items': items, 'hindsight': {'state': 'available'}}}

        with patch.object(shared, 'call_agentmesh', side_effect=respond):
            result = await shared.search_shared(None, [FOLDER_ID, child], allowed, '950DT', True)
        self.assertEqual(result['folder_ids'], [FOLDER_ID, child])
        self.assertEqual(result['semantic_state'], 'searched')
        self.assertEqual(result['items'], [child_item, ITEM])
        self.assertEqual(len(result['request_ids']), 4)
        self.assertEqual([(tool, args['folder_id']) for tool, args in calls if 'folder_id' in args],
                         [('org_knowledge_search', FOLDER_ID), ('org_memory_recall', FOLDER_ID),
                          ('org_knowledge_search', child), ('org_memory_recall', child)])


class PublicationTests(unittest.IsolatedAsyncioTestCase):
    async def test_member_mcp_publishes_standalone_document_and_reads_current_status(self):
        async def respond(session,tool,args):
            if tool=='org_knowledge_write':
                self.heading, self.body = args['title'], args['body']
                self.assertEqual(args['audience'],'organization')
                self.assertEqual(args['folder_name'],shared.FOLDER)
                self.assertNotIn('task_id',args)
                return {'data':{'knowledge_id':DOCUMENT_ID,'folder_id':FOLDER_ID}}
            self.assertEqual(tool,'knowledge_browse')
            return {'data':{'item':{**ITEM,'title':self.heading,'body':self.body}}}

        with tempfile.TemporaryDirectory() as directory, patch.object(shared,'call_agentmesh',side_effect=respond) as call:
            path=Path(directory)/'example.md'
            path.write_text('# 合成验收\n\n案例说明。')
            result=await shared.publish_markdown(None,shared.FOLDER,path)
            self.assertEqual(result['knowledge_id'],DOCUMENT_ID)
            self.assertEqual(result['index_state'],'pending')
            first=call.call_args_list[0].args[2]['client_request_id']
            await shared.publish_markdown(None,shared.FOLDER,path)
            self.assertEqual(call.call_args_list[2].args[2]['client_request_id'],first)


if __name__=='__main__':
    unittest.main()

class PartialReadbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_withdrawal_and_visibility_errors_only_skip_affected_candidate(self):
        for lost in ({**ITEM, 'id':'B', 'state':'withdrawn', 'body':'private marker'},
                     shared.AgentMeshError('NOT_FOUND_OR_NOT_VISIBLE','R'),
                     shared.AgentMeshError('INTERNAL_ERROR','R')):
            async def respond(session, tool, args):
                if tool == 'org_knowledge_search':
                    return {'data':{'items':[ITEM, {'id':'B'}]}}
                item = ITEM if args['knowledge_id']==DOCUMENT_ID else lost
                if isinstance(item, Exception):
                    raise item
                return {'data':{'item':item}}
            allowed = {DOCUMENT_ID:ITEM,'B':{**ITEM,'id':'B','body':'private marker'}}
            with patch.object(shared,'call_agentmesh',side_effect=respond):
                if isinstance(lost, shared.AgentMeshError) and lost.code=='INTERNAL_ERROR':
                    with self.assertRaises(shared.AgentMeshError):
                        await shared.search_shared(None,[FOLDER_ID],allowed,'query',False)
                    continue
                result = await shared.search_shared(None,[FOLDER_ID],allowed,'query',False)
                self.assertEqual(result['items'],[ITEM])
                self.assertTrue(result['partial_readback'])
                self.assertEqual(result['skipped_unavailable_count'],1)
                self.assertNotIn('private marker',str(result))
