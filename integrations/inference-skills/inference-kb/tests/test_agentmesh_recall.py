import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import agentmesh_recall as recall


class MemberSearchTests(unittest.IsolatedAsyncioTestCase):
    async def test_selected_knowledge_only(self):
        task = {'data': {'task': {'id': 'T'}, 'knowledge': [
            {'id': k, 'kind': 'memory', 'visibility': 'task', 'index_state': 'indexed'} for k in ('A','B')
        ]}}
        for hits, expected in ((['B'], []), (['A','B'], ['A'])):
            results = {'data': {'items': [{'id': k} for k in hits]}}
            with patch.object(recall, 'call_agentmesh', new_callable=AsyncMock) as call:
                call.side_effect = [task, results]
                answer = await recall.search_scope(None, 'task', 'T', '缓存', 'A')
                self.assertEqual([row['id'] for row in answer['data']['items']], expected)

    async def test_native_error_preserves_receipt_without_tenant_access(self):
        with patch('subprocess.check_output', side_effect=AssertionError('unexpected subprocess')), \
             patch.object(recall, 'call_agentmesh', new_callable=AsyncMock) as call:
            call.side_effect = [{'data': {'task': {'id': 'T'}}}, recall.AgentMeshError('INTERNAL_ERROR','r1')]
            with self.assertRaises(recall.AgentMeshError) as error:
                await recall.search_scope(None, 'task', 'T', '缓存')
            self.assertEqual(error.exception.request_id, 'r1')
            self.assertEqual(call.await_count, 2)
