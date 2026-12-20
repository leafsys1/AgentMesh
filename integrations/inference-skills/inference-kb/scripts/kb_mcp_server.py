#!/usr/bin/env python3
from mcp.server.fastmcp import FastMCP

import kb
from agentmesh_recall import integration_cause
from agentmesh_shared import FOLDER, library_operation, normalize_id


server = FastMCP('inference-kb', instructions='查询和维护本地推理框架经验。报告实验数据前核对适用范围和原件。',
                 log_level='WARNING')


async def shared_library(action, **kwargs):
    try:
        return await library_operation(action, FOLDER, **kwargs)
    except Exception as exc:
        reason = integration_cause(exc) or f'共享知识操作失败（{type(exc).__name__}）'
        raise ValueError(str(reason)) from None


@server.tool()
def get_taxonomy() -> dict:
    """读取推理知识库的子系统、指标和口语别名。"""
    return kb.get_taxonomy()


@server.tool()
def search_cases(terms: list[str] | None = None, environment: dict[str, str | int | float | bool] | None = None,
                 tags: list[str] | None = None, limit: int = 8, include_history: bool = False) -> dict:
    """用症状词、错误原文或环境查经验。跨场景结果仅供借鉴。"""
    return kb.search_cases(terms, environment, tags, limit, include_history)


@server.tool()
def read_case(case_id: str) -> dict:
    """读取正式经验 Markdown、适用范围、反例和实验引用。"""
    return kb.read_case(case_id)


@server.tool()
async def search_shared_cases(query: str, semantic: bool = False) -> dict:
    """搜索 AgentMesh 的推理框架知识库及所有子目录，合并关键词与可选的语义候选。"""
    return await shared_library('search', query=query, semantic=semantic)


@server.tool()
async def read_shared_case(knowledge_id: str) -> dict:
    """读取推理框架知识库及其子目录中已发布且部门全员可见的独立 Markdown。"""
    return await shared_library('read', identifier=normalize_id(knowledge_id))


@server.tool()
def read_evidence(case_id: str, artifact: str, field: str | None = None) -> dict:
    """读取已登记原件的指定指标或受限文本片段。"""
    return kb.read_evidence(case_id, artifact, field)


@server.tool()
def grep_code_or_kb(pattern: str, scope: str = 'kb', revision: str | None = None, regex: bool = False) -> dict:
    """精确搜索案例或已登记的框架源码。源码查询要求固定 revision。"""
    return kb.grep_code_or_kb(pattern, scope, revision, regex=regex)


@server.tool()
def record_feedback(query_id: str, kind: str, terms: list[str], environment: dict[str, str | int | float | bool],
                    candidate_ids: list[str], expected_ids: list[str] | None = None,
                    index_version: str | None = None, note: str = '', tags: list[str] | None = None) -> dict:
    """保存可重放的检索反馈。note 使用简短、脱敏的文字。"""
    return kb.record_feedback({
        'query_id': query_id, 'kind': kind, 'terms': terms, 'environment': environment,
        'candidate_ids': candidate_ids, 'expected_ids': expected_ids or [], 'tags': tags or [],
        'index_version': index_version, 'note': note,
    })


@server.tool()
def save_case_draft(markdown: str, evidence: list[dict] | None = None, expected_sha: str | None = None) -> dict:
    """保存经验草稿和已登记的原件引用。草稿不进入正式搜索。"""
    return kb.save_case_draft(markdown, evidence, expected_sha)


@server.tool()
def publish_case(case_id: str, draft_sha256: str, expected_sha: str | None = None,
                 request_id: str | None = None) -> dict:
    """按已审草稿 SHA 发布。review_required 表示需核对新增指纹；新发布使用新 request_id，重试沿用原 ID 和参数。更新时另传正式版本。"""
    return kb.publish_case(case_id, expected_sha, draft_sha256=draft_sha256, request_id=request_id)


if __name__ == '__main__':
    server.run(transport='stdio')
