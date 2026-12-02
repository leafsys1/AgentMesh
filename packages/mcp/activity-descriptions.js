// These labels describe the action, never the request arguments or its output.
const toolDescriptions = {
  org_context:'查看组织工作概况',project_list:'查看项目列表',task_search:'搜索任务',task_get:'读取任务详情',
  task_create:'创建团队任务',task_assign:'指派任务',task_discuss:'提交任务讨论',session_attach:'关联当前会话',
  session_status:'查询会话关联状态',task_claim:'领取任务',run_join:'接续任务执行',run_report:'记录任务进展',
  document_save:'保存选定文档',document_read:'读取成果文档',artifact_manage:'管理任务成果',task_submit:'提交任务审核',
  task_review:'审核任务成果',operation_get:'查询操作回执',knowledge_search:'检索工作知识',
  knowledge_browse:'浏览组织知识目录',org_knowledge_search:'检索已发布组织知识',org_knowledge_write:'发布独立组织知识',
  org_knowledge_withdraw:'撤回本人组织知识',org_memory_retain:'索引组织共享记忆',org_memory_recall:'召回组织共享记忆',
  knowledge_propose:'提交知识草稿',knowledge_publish:'发布知识',session_detach:'停止会话上报或撤回共享',task_handoff:'办理任务交接',
  report_generate:'生成日报草稿',resource_register:'登记计算资源',
  report_list:'查看日报',report_update:'编辑、发布或删除日报',resource_list:'查看计算资源',reservation_manage:'预约或释放计算卡',
};
const operationDescriptions = {
  initialize:'建立 MCP 连接', 'notifications/initialized':'确认 MCP 初始化', 'notifications/cancelled':'取消请求',
  ping:'检查连接', 'tools/list':'查看可用工具', 'tools/call':'调用工具', 'resources/list':'查看资源列表',
  'resources/templates/list':'查看资源模板', 'resources/read':'读取资源', 'resources/subscribe':'订阅资源',
  'resources/unsubscribe':'取消资源订阅', 'prompts/list':'查看提示模板', 'prompts/get':'读取提示模板',
  'logging/setLevel':'设置日志级别', 'completion/complete':'请求补全', 'connection/check':'检查 MCP 接入',
  batch:'批量 MCP 请求', GET:'读取 MCP 连接',DELETE:'关闭 MCP 连接',other:'其他 MCP 请求',
};
export function describeMcpAction(record) {
  return (record.tool_name && toolDescriptions[record.tool_name]) || operationDescriptions[record.operation] || 'MCP 请求';
}
