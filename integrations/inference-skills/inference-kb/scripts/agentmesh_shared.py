#!/usr/bin/env python3
"""Publish, index and retrieve the department-wide inference knowledge library."""

import argparse
import asyncio
import hashlib
import json
import tomllib
from itertools import zip_longest
from pathlib import Path
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from agentmesh_recall import AgentMeshError, IntegrationError, active_config, call_agentmesh, integration_cause
from build_index import tokenize


FOLDER = '推理框架知识库'
AUDIENCE = '部门全员'


def agentmesh_settings():
    config = tomllib.loads(active_config().read_text(encoding='utf-8'))
    server = config.get('mcp_servers', {}).get('agentmesh', {})
    if not server.get('url') or server.get('enabled') is False:
        raise IntegrationError('当前 Codex 配置没有启用 AgentMesh MCP')
    return server


def request_id(*parts):
    return str(uuid5(NAMESPACE_URL, 'inference-kb/team-library/' + '/'.join(parts)))


def normalize_id(value):
    return str(UUID(value))


async def library_folders(session, folder_name):
    root = (await call_agentmesh(session, 'knowledge_browse', {}))['data']
    folders = root.get('folders', [])
    matching = [row for row in folders if not row.get('parent_id') and row.get('name') == folder_name]
    if not matching:
        return []
    if len(matching) != 1:
        raise IntegrationError(f'部门知识库需要唯一的顶层目录「{folder_name}」')
    folder_ids = [normalize_id(matching[0]['id'])]
    if folder_name == FOLDER:
        children = {}
        for row in folders:
            if row.get('parent_id'):
                parent = normalize_id(row['parent_id'])
                children.setdefault(parent, []).append(normalize_id(row['id']))
        seen = set(folder_ids)
        for folder_id in folder_ids:
            for child in children.get(folder_id, []):
                if child not in seen:
                    seen.add(child)
                    folder_ids.append(child)

    return folder_ids


async def library_items(session, folder_name):
    folder_ids = await library_folders(session, folder_name)
    items = {}
    for folder_id in folder_ids:
        arguments = {'folder_id': folder_id}
        cursors = set()
        while True:
            page = (await call_agentmesh(session, 'knowledge_browse', arguments))['data']
            for item in page.get('items', []):
                if item.get('folder_id') == folder_id and item.get('standalone') is True:
                    items[item['id']] = item
            cursor = page.get('next_cursor')
            if not cursor:
                break
            if cursor in cursors:
                raise IntegrationError('部门目录分页游标重复')
            cursors.add(cursor)
            arguments = {'folder_id': folder_id, 'before': cursor}
    return folder_ids, items


class CaseNotVisible(IntegrationError):
    pass


async def read_shared(session, folder_ids, identifier):
    if isinstance(folder_ids, str):
        folder_ids = [folder_ids]
    item = (await call_agentmesh(session, 'knowledge_browse', {'knowledge_id': identifier}))['data'].get('item', {})
    if item.get('id') != identifier:
        raise IntegrationError('知识回执 ID 与请求不符')
    if (item.get('state') != 'published'
            or item.get('group_name') != AUDIENCE or item.get('folder_id') not in folder_ids
            or item.get('standalone') is not True or item.get('task_id') is not None):
        raise CaseNotVisible('该条目不在本次可读的组织知识范围')
    if not item.get('body'):
        raise IntegrationError('已发布条目缺少正文')
    return item


async def read_known_case(session, folder, identifier):
    folder_ids = await library_folders(session, folder)
    if not folder_ids:
        raise IntegrationError('当前成员可见目录中没有目标共享库')
    return await read_shared(session, folder_ids, identifier)


def folder_keyword_ids(allowed, query):
    terms = set(tokenize(query))
    ranked = []
    for identifier, item in allowed.items():
        title_terms = set(tokenize(item.get('title') or ''))
        body_terms = set(tokenize(item.get('body') or ''))
        score = 3 * len(terms & title_terms) + len(terms & body_terms)
        if score:
            ranked.append((score, identifier))
    return [identifier for _, identifier in sorted(ranked, reverse=True)]


def ranked_ids(results, allowed):
    per_folder = [
        [row['id'] for row in rows if allowed.get(row.get('id'), {}).get('folder_id') == folder_id]
        for folder_id, rows in results
    ]
    return [identifier for rank in zip_longest(*per_folder) for identifier in rank if identifier is not None]


async def search_shared(session, folder_ids, allowed, query, semantic):
    if not folder_ids:
        return {'folder_id': None, 'scope': 'library', 'semantic_state': 'folder_absent', 'items': [],
                'partial_readback': False, 'skipped_unavailable_count': 0}
    keyword_results = []
    semantic_results = []
    request_ids = []
    for folder_id in folder_ids:
        arguments = {'query': query, 'folder_id': folder_id, 'limit': 20}
        found = await call_agentmesh(session, 'org_knowledge_search', arguments)
        keyword_results.append((folder_id, found['data'].get('items', [])))
        if receipt := found.get('request_id'):
            request_ids.append(receipt)
        if semantic:
            try:
                recalled = await call_agentmesh(session, 'org_memory_recall', arguments)
            except (IntegrationError, httpx.RequestError):
                continue
            if receipt := recalled.get('request_id'):
                request_ids.append(receipt)
            if recalled['data']['hindsight']['state'] == 'available':
                semantic_results.append((folder_id, recalled['data']['items']))

    keyword_order = ranked_ids(keyword_results, allowed)
    keyword_source = 'agentmesh_library' if keyword_order else 'authorized_folder'
    if not keyword_order:
        keyword_order = folder_keyword_ids(allowed, query)
    literal = query.strip().casefold()
    title_order = [identifier for identifier in keyword_order
                   if literal and literal in (allowed[identifier].get('title') or '').casefold()]
    order = title_order + ranked_ids(semantic_results, allowed) + keyword_order
    selected = list(dict.fromkeys(order))[:8]
    items = []
    skipped = 0
    for identifier in selected:
        try:
            item = await read_shared(session, allowed[identifier]['folder_id'], identifier)
        except CaseNotVisible:
            skipped += 1
        except AgentMeshError as exc:
            if exc.code not in {'NOT_FOUND_OR_NOT_VISIBLE', 'NOT_FOUND', 'FORBIDDEN'}:
                raise
            skipped += 1
        else:
            items.append(item)
    semantic_state = 'not_requested'
    if semantic:
        semantic_state = 'searched' if len(semantic_results) == len(folder_ids) else (
            'partial' if semantic_results else 'unavailable')
    return {'folder_id': folder_ids[0], 'folder_ids': folder_ids, 'scope': 'library',
            'request_id': request_ids[0] if request_ids else None, 'request_ids': request_ids,
            'keyword_source': keyword_source, 'semantic_state': semantic_state, 'items': items,
            'partial_readback': bool(skipped), 'skipped_unavailable_count': skipped}


async def library_operation(action, folder, *, identifier=None, query=None, semantic=False, markdown=None):
    if action in ('sync', 'publish') and folder != FOLDER:
        raise IntegrationError(f'共享 Hindsight 库只同步「{FOLDER}」中的发布内容')
    server = agentmesh_settings()
    async with httpx.AsyncClient(headers=server.get('http_headers', {}), timeout=15) as http:
        async with streamable_http_client(server['url'], http_client=http) as (reader, writer, _):
            async with ClientSession(reader, writer) as session:
                await session.initialize()
                if action == 'publish':
                    return await publish_markdown(session, folder, markdown)
                if action == 'init-index':
                    tools = await session.list_tools()
                    if 'org_memory_retain' not in {tool.name for tool in tools.tools}:
                        raise IntegrationError('当前 AgentMesh 尚未提供组织记忆入口')
                    return {'index_management': 'agentmesh', 'scope': 'organization'}
                if identifier:
                    item = await read_known_case(session, folder, identifier)
                    folder_id = item['folder_id']
                    if action == 'sync':
                        receipt = await call_agentmesh(session, 'org_memory_retain', {
                            'client_request_id': str(uuid4()), 'audience': 'organization', 'knowledge_id': identifier})
                        return receipt['data']
                    return {'folder_id': folder_id, 'item': item}
                folder_ids, allowed = await library_items(session, folder)
                return await search_shared(session, folder_ids, allowed, query, semantic)


async def publish_markdown(session, folder, file):
    markdown = file.read_text(encoding='utf-8')
    heading = markdown.splitlines()[0] if markdown else ''
    if not heading.startswith('# ') or len(markdown) > 100_000:
        raise IntegrationError('Markdown 首行须为标题，正文最长 100,000 个 Unicode 字符')
    revision = hashlib.sha256(markdown.encode()).hexdigest()
    receipt = (await call_agentmesh(session, 'org_knowledge_write', {
        'client_request_id': request_id('org-publish', folder, revision),
        'audience': 'organization', 'folder_name': folder, 'title': heading[2:].strip(), 'body': markdown,
    }))['data']
    item = await read_shared(session, receipt['folder_id'], receipt['knowledge_id'])
    if item.get('title') != heading[2:].strip() or item['body'].rstrip() != markdown.rstrip():
        raise IntegrationError('已发布条目回读与提交的成稿不一致，请按发布回执核对：' + item['id'])
    return {'published_knowledge_id': item['id'], 'knowledge_id': item['id'], 'folder_id': item['folder_id'],
            'state': item['state'], 'index_state': item['index_state'], 'audience': 'organization'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--folder', default=FOLDER)
    commands = parser.add_subparsers(dest='command', required=True)
    search = commands.add_parser('search')
    search.add_argument('query')
    search.add_argument('--semantic', action='store_true')
    for name in ('read', 'sync'):
        commands.add_parser(name).add_argument('knowledge_id', type=UUID)
    commands.add_parser('publish').add_argument('markdown', type=Path)
    commands.add_parser('init-index')
    args = parser.parse_args()
    try:
        if args.command == 'init-index':
            result = asyncio.run(library_operation('init-index', args.folder))
        elif args.command == 'publish':
            result = asyncio.run(library_operation('publish', args.folder, markdown=args.markdown))
        elif args.command == 'search':
            result = asyncio.run(library_operation('search', args.folder, query=args.query, semantic=args.semantic))
        else:
            result = asyncio.run(library_operation(args.command, args.folder, identifier=str(args.knowledge_id)))
    except Exception as exc:
        message = integration_cause(exc) or f'共享知识操作失败（{type(exc).__name__}）'
        parser.exit(1, f'{message}\n')
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
