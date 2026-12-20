#!/usr/bin/env python3
"""Recall authorized project or task knowledge through the member AgentMesh endpoint."""

import argparse
import asyncio
import json
import os
import tomllib
from pathlib import Path
from uuid import UUID

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client


class IntegrationError(Exception):
    pass


class AgentMeshError(IntegrationError):
    def __init__(self, code, request_id=None):
        self.code = code
        self.request_id = request_id
        super().__init__(f'AgentMesh {code}' + (f'（请求 {request_id}）' if request_id else ''))


def integration_cause(error):
    if isinstance(error, IntegrationError):
        return error
    if isinstance(error, BaseExceptionGroup):
        for child in error.exceptions:
            if cause := integration_cause(child):
                return cause
    return None


def active_config():
    return Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'config.toml'


async def call_agentmesh(session, tool, arguments):
    result = await session.call_tool(tool, arguments)
    try:
        data = result.structuredContent or json.loads(result.content[0].text)
    except (AttributeError, IndexError, TypeError, ValueError) as exc:
        raise IntegrationError(f'AgentMesh {tool} 未返回结构化回执') from exc
    if not isinstance(data, dict):
        raise IntegrationError(f'AgentMesh {tool} 未返回对象')
    if result.isError or 'error' in data:
        raise AgentMeshError(data.get('error', {}).get('code', 'TOOL_ERROR'), data.get('request_id'))
    if not isinstance(data.get('data'), dict):
        raise IntegrationError(f'AgentMesh {tool} 回执缺少 data')
    return data


async def authorized_task(session, task_id):
    receipt = await call_agentmesh(session, 'task_get', {'task_id': task_id, 'sections': ['overview', 'knowledge']})
    if str(receipt['data'].get('task', {}).get('id')) != task_id:
        raise IntegrationError('任务授权回执没有匹配所请求的任务')
    return receipt


async def search_scope(session, scope, scope_id, query, identifier=None):
    query_scope = {f'{scope}_id': scope_id}
    if scope == 'task':
        task = await authorized_task(session, scope_id)
        if identifier and not any(
            row.get('id') == identifier and row.get('kind') == 'memory'
            and row.get('visibility') in {'task', 'project'} and row.get('index_state') == 'indexed'
            for row in task['data'].get('knowledge', [])
        ):
            raise IntegrationError('指定记忆未出现在该任务当前可见且已索引的列表中')
    else:
        projects = await call_agentmesh(session, 'project_list', {})
        if not any(row.get('id') == scope_id for row in projects['data'].get('projects', [])):
            raise IntegrationError('该项目未出现在当前 AgentMesh 授权列表中')
    result = await call_agentmesh(session, 'knowledge_search', {
        **query_scope, 'scope_selector': scope, 'query': query, 'limit': 5,
    })
    if identifier:
        result['data'] = {'items': [row for row in result['data'].get('items', [])
                                    if row.get('knowledge_id', row.get('id')) == identifier]}
    return {'backend': 'agentmesh', **query_scope, **result}


async def recall_scope(scope, scope_id, query, identifier=None, config_path=None):
    config = tomllib.loads((config_path or active_config()).read_text(encoding='utf-8'))
    server = config.get('mcp_servers', {}).get('agentmesh', {})
    if not server.get('url') or server.get('enabled') is False:
        raise IntegrationError('当前 Codex 配置没有启用 AgentMesh MCP')
    async with httpx.AsyncClient(headers=server.get('http_headers', {}), timeout=15) as http:
        async with streamable_http_client(server['url'], http_client=http) as (reader, writer, _):
            async with ClientSession(reader, writer) as session:
                await session.initialize()
                return await search_scope(session, scope, scope_id, query, identifier)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    scope = parser.add_mutually_exclusive_group(required=True)
    scope.add_argument('--task-id', type=UUID, help='从 AgentMesh 获取的实际任务 ID')
    scope.add_argument('--project-id', type=UUID, help='从 AgentMesh 获取的实际项目 ID')
    parser.add_argument('--query', required=True, help='要查找的现象或术语')
    parser.add_argument('--knowledge-id', type=UUID, help='从该任务知识列表获取的记忆 ID')
    parser.add_argument('--config', type=Path, help='当前 Codex 的 AgentMesh 配置文件')
    args = parser.parse_args()
    if not args.query.strip():
        parser.error('--query 需要症状或术语')
    if args.knowledge_id and not args.task_id:
        parser.error('--knowledge-id 需要 --task-id')
    try:
        result = asyncio.run(recall_scope(
            'task' if args.task_id else 'project', str(args.task_id or args.project_id),
            args.query, str(args.knowledge_id) if args.knowledge_id else None, args.config,
        ))
    except Exception as exc:
        # Transport exceptions can contain the credentialed MCP endpoint.
        reason = integration_cause(exc) or f'无法完成授权查询（{type(exc).__name__}）'
        parser.exit(1, f'{reason}\n')
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
