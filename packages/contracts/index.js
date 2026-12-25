import { z } from 'zod';
import { githubCommit } from './repositories.js';

export const id = z.uuid();
const nilId='00000000-0000-0000-0000-000000000000';
const optionalId=id.nullish().transform(value=>value&&value!==nilId?value:undefined)
  .describe('可选，只有从当前工具回执取得实际 ID 时才填写，否则省略或传 null。');
export const account = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export const text = (max, min = 1) => z.string().trim().min(min).max(max);
const maxOrganizationKnowledgeChars = 100_000;
// ECMAScript strings use UTF-16. JSON Schema maxLength counts Unicode code points.
const organizationKnowledgeBody = z.string()
  .refine(value => Array.from(value).length <= maxOrganizationKnowledgeChars, '组织知识正文最多 100,000 个字符')
  .trim().min(1).meta({maxLength:maxOrganizationKnowledgeChars});
const lines = (length = 20) => z.array(text(600)).max(length);
const refs = z.array(id).max(25).default([]);
const time = z.iso.datetime({ offset: true });
const version = z.number().int().positive();
const req = { client_request_id: id };
const task = { task_id: id };
const grant = { binding_id: id };
const run = { ...grant, run_id: id, epoch: version };
const optional = schema=>schema.nullish().transform(value=>value??undefined);
const requireFields=(fields,value,ctx)=>{
  for(const field of fields)
    if(value[field]===undefined) ctx.addIssue({code:'custom',path:[field],message:'此操作需要该字段'});
};
const sharing = z.object({
  level: z.literal('task_summary').default('task_summary'),
  allow_selected_artifacts: z.boolean().default(true),
  auto_archive_progress: z.boolean().optional().describe('经用户同意后，将后续阶段进展、交接检查点自动归档为 Markdown 产物。需要同时允许提交产物。'),
  allow_report_derivation: z.boolean().default(true),
  allow_wiki_derivation: z.boolean().default(false),
  allow_memory_derivation: z.boolean().default(false),
}).strict();
const confirmation = z.object({
  confirmed: z.literal(true), method: z.literal('native_conversation'),
  policy_version: z.literal('1.1'),
}).strict();
const format = z.enum(['markdown','text','json','csv']);
const template = z.enum(['general','deployment','benchmark','accuracy','incident','handoff']);
const taskStatus = z.enum(['draft','ready','in_progress','blocked','in_review','done','cancelled']);
const continuation = {
  collaboration: text(500).optional(),
  execution_context: z.object({
    target:text(160).optional(),
    access_ref:text(240).optional(),
    container:text(200).optional(),
    workdir:text(400).optional(),
    evidence_dir:text(400).optional(),
    devices:text(240).optional(),
    card_ids:z.array(z.string().regex(/^[a-zA-Z\d][a-zA-Z\d_.-]{0,23}$/)).min(1).max(64).optional()
      .describe('已知宿主卡号时按独立项填写，供计算资源页面核对；设备映射继续填 devices。'),
    reservation:text(160).optional(),
  }).strict().optional(),
};
const checkpoint = z.object({
  ...continuation,
  kind: z.enum(['progress','blocked','turn_end','handoff','correction']),
  stage: text(120), summary: text(8000),
  user_context:text(600).optional().describe('仅填写本任务经员工授权可共享的需求摘要，省略凭据、聊天原文和私人内容。'),
  decisions: lines().default([]), blockers: lines().default([]), next_actions: lines().default([]),
  evidence_refs: refs, corrects_checkpoint_id: optionalId,
  reported_state: z.enum(['working','waiting_input','waiting_resource','waiting_external','paused','completed','failed','cancelled']).default('working'),
  update_due_at: time.optional(),
  turn: z.object({
    mode: z.enum(['conversation','goal']), number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    occurred_at: time, task_point: text(240), goal_ref: text(120).optional(),
  }).strict().optional(),
}).strict();
const document = {
  title: text(160), format, content: z.string().min(1).max(65536), source_refs: refs,
  document_id: optionalId, expected_version: version.optional(),
};
const acceptResult = z.object({
  criterion_id: id,
  result: z.enum(['pass','fail','pending','waived']),
  note: text(2000,0).default(''),
  evidence_refs: refs,
  waiver_by: account.optional(),
  waiver_reason: text(400).optional(),
}).strict();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const MAX_UPLOAD_BYTES = Number(process.env.HUB_MAX_UPLOAD_BYTES || 50 * 1024 * 1024);
const file = {
  filename: text(180), mime: z.string().regex(/^[\w.+-]+\/[\w.+-]+$/).max(120).default('application/octet-stream'),
  bytes: z.number().int().min(1).max(MAX_UPLOAD_BYTES), sha256: sha256.optional(),
};
const artifactTask = { ...task, ...grant, run_id: optionalId };
const object = shape => z.object(shape).strict();

const summarySections = [
  ['任务 / 轮次 / 时间', '写任务编号、已知轮次和发生时间。客户端提供轮次时优先填入 checkpoint.turn。'],
  ['本轮已验证', '记录新结论和验证条件。仍待核对的结论注明待验证。'],
  ['证据与成果', '引用有权访问的成果版本、报告、日志或代码提交。选定文档上传后记录版本 ID。'],
  ['执行环境与位置', '已知时记录目标机、批准的连接入口或手册编号、容器或镜像、工作目录、过程文档目录、宿主机与容器内 NPU 卡号对应关系和预约状态。连接信息仅写入口引用，凭据由各成员在自己的授权环境使用。'],
  ['当前状态', '说明执行状态、剩余验收项和阻塞。仍在运行的作业记录其归属。'],
  ['下一步', '写接手人先做什么、使用哪些输入，以及看到什么算通过。'],
  ['需要谁协作', '写需要哪位成员协助哪件事。本人继续时填写「暂无，由当前执行者继续」，并照常说明下一步。'],
];
const checkpointLanguage='中文任务的检查点使用简体中文撰写阶段标题、摘要、决策、阻塞和下一步。保留技术名词、指标、阶段编号、提交号和证据路径原文。会话回复和检查点分别撰写，上报时也须核对语言。';
export const taskSummaryTemplate = {
  uri:'hub://templates/task-summary/1',
  text:[
    '# 团队任务总结模板',
    '用于已授权关联的团队任务。只记录与该任务有关的新增结果、交接信息和选定成果。',
    checkpointLanguage,
    ...summarySections.map(([title,guide])=>`## ${title}\n${guide}`),
    '阶段进展用 run_report。摘要填 checkpoint.summary。执行位置与协作分别填 checkpoint.execution_context 和 checkpoint.collaboration。证据版本、阻塞和下一步优先填 checkpoint.evidence_refs、blockers 和 next_actions。',
    '换人时用 task_handoff。交接摘要填 capsule.summary，并保留当前仍有效的 execution_context。后续步骤、证据版本和待确认事项分别填 next_actions、evidence_refs 和 open_questions。',
    '最终送审用 task_submit。summary 汇总验收结论，逐条引用已提交的证据与成果版本。',
  ].join('\n\n'),
};
const summaryFormat = '按统一总结格式记录'+summarySections.map(([title])=>title).join('、')+'。详细模板 '+taskSummaryTemplate.uri+'。';

export const taskCreationForm = {
  presentation:'single_question_batch',
  questions:[
    {id:'project',header:'团队项目',question:'任务归属哪个团队项目？',type:'choice',when:'有多个可写项目且用户尚未选定。选项来自授权项目列表。'},
    {id:'title',header:'任务标题',question:'这项任务叫什么？',type:'text',when:'缺少标题。'},
    {id:'goal',header:'任务目标',question:'任务要达成什么结果？',type:'text',when:'缺少目标。'},
    {id:'acceptance',header:'验收标准',question:'满足哪些条件算完成？请填至少一条。',type:'text',when:'没有可核对的验收标准。'},
    {id:'visibility',header:'可见范围',question:'哪些人可以查看任务？',type:'choice',when:'可见范围未明确。请选择团队项目成员或指定成员。',
      options:[{label:'项目成员',description:'授权团队项目成员可见。'},{label:'指定成员',description:'需指定至少一位其他协作成员。'}]},
    {id:'allowed_members',header:'可见成员',question:'允许哪些成员查看？',type:'text',when:'用户要求指定成员可见且名单未明确。'},
    {id:'publish',header:'发布确认',question:'是否按本表单发布任务并启用标准工作关联？',type:'choice',when:'尚未明确同意按该内容和范围发布。',
      options:[{label:'确认按本表单发布',description:'提交后创建团队任务。'},
        {label:'只整理草稿',description:'保留当前填写，不提交到工作台。'}]},
  ],
  guidance:'根据已知内容只选缺失项，用一次原生提问调用的 questions 数组提交整组，保留独立 ID。文本项各用独立填空，选项项用单选。提示拟归属项目及已知范围。员工一次提交整组答案。跳过、取消或仅留草稿不得发布。若当前客户端没有原生表单，在聊天中列出独立编号的字段。',
};

export const tools = {
  org_context: {
    desc: '只读入口。新会话首条明确交办团队工作或首次启动团队工作 Goal，且已查明未关联时，可用 org_context 获取可领取任务。优先用一次原生提问提供已有任务、新建并关联、保持私人，等员工确认再写入。普通问答和私人话题不触发。员工问「看看有没有待接的新任务」「有什么任务可领」时直接调用 org_context({})，用 claimable_tasks 回答，逐项给出 TASK 编号、标题和项目。claimable_tasks 由服务端按当前账号和领取规则筛选，含指派给本人及未指派的可领任务。已有项目 ID 时才用项目过滤。查看清单不会关联或领取。',
    read: true, schema: object({ project_id: text(160,0).nullish().transform(value=>value||undefined)
      .describe('可选过滤，通常省略或传 null。使用项目工具返回的 ID。') }),
  },
  project_list: {
    desc: '列出当前员工有权访问的项目、可否创建任务及唯一可写的团队项目。新建团队任务时先用 {} 获取项目和结构化 task_form。把缺失字段分别作为同一次客户端提问的 questions 数组项，每个字段一个独立填空或选项。也可按项目名搜索。',
    read: true, schema: object({ query: text(160).describe('可选项目名称关键词。未指定项目时省略。').optional() }),
  },
  task_search: {
    desc: '按标题关键词或 TASK-编号查找授权任务。列出可领取任务传 filters:{claimable:true}，省略 query 和 mine，除非员工明确给出标题、编号或只看本人相关范围。自然问句、状态词和项目名不填入 query。查询不会建立会话关联。',
    read: true, schema: object({
      query: text(120,0).optional(),
      filters: object({ project_id: optionalId, status: taskStatus.nullish().transform(value=>value??undefined), mine: z.boolean().optional(),
        claimable:z.boolean().optional().describe('只返回当前账号有权限领取的待领任务，包括未指派的任务。'),
        assignee:z.string().regex(/^(none|[a-z][a-z0-9-]{0,31})$/).optional().describe('按负责人账号筛选；传 none 表示只看未指派任务。') }).optional(),
      cursor: z.string().regex(/^\d{1,16}$/).nullish().transform(value=>value&&Number(value)>0?value:undefined),
      limit: z.number().int().min(1).max(50).default(20),
    }),
  },
  task_get: {
    desc: '读取任务目标、验收项、检查点、产物清单、交接及材料包。要读列表中某个文本成果的正文，使用 document_read。',
    read: true, schema: object({ ...task, sections: z.array(z.enum(['overview','progress','runs','artifacts','collaboration','knowledge','sharing','submissions','repositories','capsule'])).max(10).optional() }),
  },
  task_create: {
    desc: '发布团队待领取任务并自动为创建者建立工作关联。可见范围为项目成员或指定成员。私人工作留在客户端。先调用 project_list，员工可按名称选项目。仅一个可写团队项目时经用户确认可省略项目字段。按 task_form 一次补齐缺项并确认发布。已知当前会话稳定标识时传 native_session_ref。回执返回任务和 binding，需要开始执行时按用户要求调用 task_claim。',
    schema: object({
      ...req, client_request_id: id.describe('Agent 为本次发布生成的请求键。重试使用同一个值，无需用户提供。'),
      project_id: optionalId.describe('可选，使用项目工具返回的 ID。按 project_name 指定时可省略或传 null。'),
      project_name: text(160).describe('可选，项目工具返回的完整项目名。任务标题填 title。').optional(),
      title: text(160), goal: text(8000), constraints: lines().default([]),
      acceptance: z.array(text(600)).min(1).max(20), visibility: z.enum(['project','restricted']),
      sharing_intent: z.literal('user_confirmed'), allowed_members: z.array(account).max(40).default([]),
      assignee_id: account.optional(), reviewer_id: account.optional(), template: template.default('general'),
      native_session_ref:text(120).optional().describe('客户端提供的本会话稳定标识，已知时填写。'),
    }),
  },
  task_assign: {
    desc: '按任务创建者或项目维护者要求指派待领取任务。先用 task_search 和 task_get 取任务和版本。没有填写清楚接收人时确认其账号。已有执行责任的任务通过 task_handoff 交接。',
    schema: object({ ...req, ...task, expected_version:version, assignee_id:account.nullable() }),
  },
  task_discuss: {
    desc: '向已授权关联的团队任务发留言、提问或答复。只发送用户明确同意共享的当前任务内容。',
    schema: object({ ...req,...task,...grant,kind:z.enum(['comment','question','answer']),body:text(5000),
      target_id:optional(account),question_id:optionalId })
      .superRefine((value,ctx)=>{if(value.kind==='answer')requireFields(['question_id'],value,ctx);}),
  },
  session_attach: {
    desc: '用于用户明确要求把工作会话加入已有任务。统一启用选定产物、阶段和交接归档、日报、Wiki 草稿、工作记忆。已知时填写当前会话稳定标识 native_session_ref。新建任务和认领待办时会自动建立关联。',
    schema: object({ ...req, ...task, share_policy: sharing.optional().describe('兼容旧客户端，当前关联采用统一任务提交用途。'), user_confirmation: confirmation, native_session_ref: text(120).optional(),
      existing_binding_id: optionalId, expected_generation: version.optional(),
    }),
  },
  session_status: {
    desc: '按本人绑定、指定任务或当前会话的稳定标识查已有协作状态，查询不会附着新会话。新会话首条明确交办团队工作或首次启动团队工作 Goal 时，可先只读核对当前会话是否已关联。已关联、已提醒或已选择私人的会话跳过归属提醒。按会话查询会返回最近检查点及 can_report。提供 binding_id 时读取该绑定，若同时提供会话标识则核对其是否一致。原会话恢复时沿用有效的 binding_id、run_id、epoch 和 generation。',
    read: true, schema: object({ binding_id: optionalId, task_id: optionalId, native_session_ref: text(120).optional() })
      .refine(v=>Boolean(v.binding_id || v.task_id || v.native_session_ref)),
  },
  task_claim: {
    desc: '按用户明确要求认领任务。先用 org_context 的 claimable_tasks 找待办。传真实任务 ID、最新版本和固定请求键。新会话有 native_session_ref 就填写，此时 binding_id 省略或传 null，服务端自动关联。多个匹配时按编号请用户选定。仅查看时用只读工具。',
    schema: object({ ...req, ...task, binding_id:optionalId, native_session_ref:text(120).optional(), expected_version: version }),
  },
  run_join: {
    desc: '员工要求继续自己在网页认领的任务时，用 task_search 和 task_get 找当前执行，调用本工具，requested_role=reporter，省略网页 binding_id。已知时传当前 native_session_ref。会自动关联员工的 Agent 并保留同一 run_id 和 epoch。读取回执中的 binding.id 和 generation，用 run_report 提交。已有其他 Agent 上报时，先核对旧会话及远端作业，再用 replace_binding_id 与 reconciled 转移。旁观使用本人已有 binding_id。',
    schema: object({ ...req, run_id: id, requested_role: z.enum(['observer','reporter']), expected_epoch: version,
      binding_id:optionalId.describe('当前 Agent 已关联时传真实 binding_id。接续网页认领时省略或传 null。'),
      native_session_ref:optional(text(120)).describe('当前 Agent 会话的稳定标识。若同时传 binding_id，两者必须一致。'),
      replace_binding_id:optionalId,reconciled:optional(z.literal(true)) }),
  },
  run_report: {
    desc: '有实质进展、阻塞或准备结束本轮时保存已授权的检查点。'+checkpointLanguage+summaryFormat+
      '执行位置填 checkpoint.execution_context，已知宿主计算卡时填写 card_ids，访问入口只填引用。自己继续时 checkpoint.collaboration 填「暂无，由当前执行者继续」。已知轮次写入 checkpoint.turn。可附选定小文本。若有新需求，将员工已授权共享的业务要点写入 checkpoint.user_context。用户允许同步代码版本时，将与任务有关、已推送到 GitHub 的提交填入 git_commits，使用真实仓库名、完整 SHA 和 Git 提交时间。员工可在仓库看板打开该提交。超时用原请求键查回执。',
    schema: object({ ...req, ...run, expected_generation:version.optional(),
      preserve_state:optional(z.boolean()).describe('续传补交旧轮末摘要时才设 true。记录当前状态（尤其暂停交接）时省略或设 false。'),
      checkpoint, selected_documents:z.array(object(document)).max(5).default([]), git_commits:z.array(githubCommit).max(10).optional() }),
  },
  document_save: {
    desc: '直接保存明确选定的 Markdown、文本、JSON 或 CSV 正文，UTF-8 最大 64 KiB。修订新建版本，路径不视为内容。',
    schema: object({ ...req, ...artifactTask, ...document }),
  },
  document_read: {
    desc: '读取有权查看的 Markdown、文本、JSON 或 CSV 成果正文。artifact_version_id 使用 task_get 的 artifacts 列表中该版本的 id。',
    read: true, schema: object({ artifact_version_id:id }),
  },
  artifact_manage: {
    desc: 'prepare 使用任务、绑定、文件名、类型、字节数取得短期上传票据。上传正确字节后使用 commit 和 upload_id 提交。register_link 传任务、绑定、标题、引用类型和地址，外部链接或本地路径表示引用。与当前操作无关的可选字段省略或传 null。',
    schema: object({ ...req,action:z.enum(['prepare','commit','register_link']),task_id:optionalId,binding_id:optionalId,
      run_id:optionalId,upload_id:optionalId,filename:optional(file.filename),mime:optional(file.mime),
      bytes:optional(file.bytes),sha256:optional(sha256),title:optional(text(160)),
      reference_kind:optional(z.enum(['external_link','local_reference'])),reference:optional(text(1000)),
    }).superRefine((value,ctx)=>requireFields({
      prepare:['task_id','binding_id','filename','mime','bytes'],
      commit:['upload_id'],
      register_link:['task_id','binding_id','title','reference_kind','reference'],
    }[value.action],value,ctx)),
  },
  task_submit: {
    desc: '达到任务验收要求后提交审核快照。'+summaryFormat+
      '使用当前任务版本、本人绑定和执行代次。acceptance_results 逐项填 criterion_id、result=pass 和成果版本 ID。artifact_versions 列出这些已提交版本。可用 git_commits 补登用户允许共享的已推送 GitHub 提交。需要上报本轮进展时先保存检查点，送审成功后省略轮末补传标记。',
    schema: object({ ...req, ...task, ...run, expected_version: version, summary: text(8000), acceptance_results: z.array(acceptResult).min(1).max(20),
      artifact_versions: z.array(id).min(1).max(25), environment: text(1600,0).default(''),
      source_revision: text(160,0).default(''), limitations: lines().default([]), next_actions: lines().default([]), git_commits:z.array(githubCommit).max(10).optional(),
    }),
  },
  task_review: {
    desc: '任务归属人或授权审核者处理已提交的成果。归属人可审核自己或其 Agent 的提交，其他审核者审核他人提交。先读任务验收项和最近的提交记录。',
    schema: object({ ...req, submission_id:id, decision:z.enum(['accepted','changes_requested','rejected']),
      expected_version:version, note:text(4000) }),
  },
  operation_get: {
    desc: '用回执 ID，或发生超时时原请求键和动作名，检查已确认写操作。始终校验当前可见性。',
    read: true, schema: object({ operation_id: optionalId, client_request_id: optionalId, operation_kind: text(64).optional() })
      .refine(v=>Boolean(v.operation_id || (v.client_request_id && v.operation_kind))),
  },
  knowledge_search: {
    desc: '检索有权查看的工作知识。scope_selector=library 搜索部门全员可见的已发布知识，查看组织目录使用 knowledge_browse。历史接续用结果的 task_id 或任务编号，再用 task_get 读最新检查点和执行状态。语义召回仅提供候选。',
    read: true, schema: object({
      query: text(140), project_id: optionalId, author_filter: account.optional(),
      scope_selector: z.enum(['authorized','library','personal','project','task','shared']).default('authorized'),
      task_id: optionalId, limit: z.number().int().min(1).max(30).default(15),
    }),
  },
  knowledge_browse: {
    desc: '只读浏览部门全员共用的知识目录。传 {} 返回完整目录树及顶层文档，传 folder_id 查看对应目录下的文件，传返回的 next_cursor 为 before 翻页。单独传 knowledge_id 读取一条已发布知识正文和附件信息。草稿、源任务和项目记忆另按各自权限管理。',
    read:true,schema:object({folder_id:optionalId,knowledge_id:optionalId,before:optionalId})
      .refine(input=>!input.knowledge_id||(!input.folder_id&&!input.before)),
  },
  org_knowledge_search: {
    desc:'独立检索部门全员可见的已发布知识。支持按 folder_id 限定目录和全文关键词，不使用会话绑定。凭命中的 id 用 knowledge_browse 读原文。',
    read:true,schema:object({query:text(140),folder_id:id.optional(),limit:z.number().int().min(1).max(30).default(15)}),
  },
  org_knowledge_write: {
    desc:'按 Skill 将选定的、获准全员共享的 Markdown 发布为独立组织知识，同时将同一文档排队写入组织 Hindsight。单篇正文最多 100,000 个 Unicode 字符。无需任务、绑定或网页 Cookie。folder_name 支持查找或创建同名顶层目录。用稳定请求键重试。',
    schema:object({...req,audience:z.literal('organization'),title:text(160),body:organizationKnowledgeBody,
      folder_id:id.optional(),folder_name:text(80).optional()}).refine(v=>!(v.folder_id&&v.folder_name)),
  },
  org_knowledge_withdraw: {
    desc:'作者按用户指定的知识 ID 撤回本人已发布的独立组织知识。撤回后停止展示和检索，后台清理对应组织索引。每篇使用独立的 client_request_id，重试沿用原键。',
    schema:object({...req,knowledge_id:id,confirm:z.literal(true)}),
  },
  org_memory_retain: {
    desc:'用本人 MCP 凭据索引或重试已发布的独立组织 Markdown。使用 knowledge_id，indexed 表示已读回核实。任务来源、草稿与撤回内容不可送入该索引。',
    schema:object({...req,audience:z.literal('organization'),knowledge_id:id}),
  },
  org_memory_recall: {
    desc:'跨会话从独立组织 Hindsight 库语义召回全员可读案例。可按 folder_id 过滤，返回经当前发布状态校验的知识 ID 和原文片段。没有任务也可调用。',
    read:true,schema:object({query:text(500),folder_id:id.optional(),limit:z.number().int().min(1).max(30).default(10)}),
  },
  knowledge_propose: {
    desc: '提交 Wiki 草稿、复盘或记忆候选。必须有当前绑定或用户对发布的明确确认，且来源引用可验证。',
    schema: object({ ...req, ...task, binding_id: optionalId, sharing_intent: z.literal('user_confirmed').optional(),
      kind: z.enum(['wiki','memory','retrospective']), title: text(160), body: text(8000),
      visibility: z.enum(['private','task']).default('private'), source_refs: refs,
    }),
  },
  knowledge_publish: {
    desc: '按用户明确同意发布指定草稿。Wiki 与复盘发布后部门全员可见，用户确认该受众后传 confirm=true。服务端核对作者或维护权限以及来源许可。任务和项目记忆仍按现有权限。',
    schema: object({ ...req, knowledge_id:id,confirm:z.boolean().optional() }),
  },
  report_generate: {
    desc: '让 Codex 按北京时间指定日期整理一份日报草稿。来源包括当日授权的 Agent 上报和工作记忆。没有来源时返回失败说明并记录日志。同人同日重复请求沿用生成记录。',
    schema: object({ ...req, day:z.iso.date(),project_id:optionalId,mode:z.enum(['codex','template','dsh','hindsight']).default('codex') }),
  },
  report_list: {
    desc: '查看可以读取的日报及生成状态。先用空参数列出日期、版本和状态，指定 report_id 后读该份正文。',
    read:true,schema:object({report_id:optionalId}),
  },
  report_update: {
    desc: '员工明确要求时编辑、发布或删除自己的日报。先用 report_list 核对目标版本与可用群组。个人日报发布要求 confirm=true，并传员工明确选择的 group_id。项目日报按项目权限发布。编辑和删除传当前正文 expected_body。',
    schema:object({...req,report_id:id,action:z.enum(['edit','publish','delete']),body:optional(text(64000,0)),
      expected_body:optional(z.string().max(64000)),confirm:optional(z.boolean()),group_id:optionalId})
      .superRefine((value,ctx)=>{if(value.action==='edit')requireFields(['body'],value,ctx);}),
  },
  resource_register: {
    desc: '组织管理员按明确授权在计算资源目录登记节点和卡号。仅登记台账，无需连接节点，也不执行预约；登记后为待核对。员工只需上报实际任务资源时，使用 run_report 的 execution_context。',
    schema: object({ ...req,label:text(120),node:text(160),cards:z.array(text(24)).min(1).max(64),
      tags:z.array(text(32)).max(20).default([]),sharing_intent:z.literal('user_confirmed') }),
  },
  resource_list: {
    desc:'查计算资源台账、有效及待开始的预约和可见任务的观察记录。已结束的预约可在网页「预约记录」中查看。用户按节点或名称预约时先查目录，自行使用工具返回的 ID。',
    read:true,schema:object({}),
  },
  reservation_manage: {
    desc:'按员工明确要求登记或提前结束计算卡预约。预约到期自动结束，无需调用 release，不会停止机器上的作业。多个成员或任务可以在相同时段共享同一节点和卡号，各自登记和上报。reserve 填任务、资源、卡号、含时区的起止时间。仅提前结束时使用 release，填 reservation_id 和核对依据 evidence。缺字段时用一次交互补齐，预约台账与机器上的作业分别核对。',
    schema:object({...req,action:z.enum(['reserve','release']),task_id:optionalId,resource_id:optionalId,reservation_id:optionalId,
      cards:optional(z.array(text(24)).min(1).max(64)),start_at:optional(time),end_at:optional(time),evidence:optional(text(2000))})
      .superRefine((value,ctx)=>requireFields(value.action==='reserve'?['task_id','resource_id','cards','start_at','end_at']:['reservation_id','evidence'],value,ctx)),
  },
  session_detach: {
    desc: '员工明确要求停止本会话同步或撤回共享时才使用。停止同步保留已有记录，撤回阻止读取和派生。暂停执行并交接时，用 run_report 记录暂停，保留工作关联供 task_handoff 使用。',
    schema: object({ ...req, ...grant, mode: z.enum(['stop_sync','revoke_sharing']), expected_generation: version }),
  },
  task_handoff: {
    desc: '发起交接前核对旧执行与外部作业。用户确认暂停后，若执行尚未上报暂停或结束，先用 run_report 记录 reported_state=paused。发起交接用 action=propose，传 task_id、本人 binding_id、最新 expected_version、to_member、reconciled 和 capsule。'+summaryFormat+
      '用 capsule.summary、execution_context、next_actions、evidence_refs 和 open_questions 记录接手材料。接收人用 org_context 的 pending_handoffs 找到交接，再用 action=accept、handoff_id 和任务版本接手。可提供已有 binding_id 或本会话稳定标识。',
    schema: object({ ...req,action:z.enum(['propose','accept','reject','cancel']),expected_version:version,
      task_id:optionalId,binding_id:optionalId,handoff_id:optionalId,to_member:optional(account),
      native_session_ref:optional(text(120)),reconciled:optional(z.boolean()),
      capsule:optional(object({ ...continuation,summary:text(4000),next_actions:lines().default([]),evidence_refs:refs,open_questions:lines().default([]) })),
    }).superRefine((value,ctx)=>requireFields(value.action==='propose'?['task_id','binding_id','to_member','reconciled','capsule']:['handoff_id'],value,ctx)),
  },
  tuning_status: {
    desc: '查询调优工作流状态、主控与各分支进展、16-Die 租约池及 Token 柔性守护状态。传 workflow_id 查单个工作流详情，省略则列出当前可见的调优工作流。',
    read: true,
    schema: object({ workflow_id: optionalId }),
  },
  tuning_decide: {
    desc: '对调优工作流执行结构化控制动作（dispatch_branch 派活、add_branch 新增执行分支、force_pause、resume、mark_design_ready、quarantine_branch、reconcile_branch、cancel_trial、partial_accept、change_objective、waive_accept、submit_delivery、delivery_review、guardrail_ack）。',
    schema: object({
      ...req,
      workflow_id: id,
      action: z.enum(['dispatch_branch','add_branch','sync_compute_env','force_pause','resume','mark_design_ready','quarantine_branch','reconcile_branch','cancel_trial','partial_accept','change_objective','waive_accept','submit_delivery','delivery_review','guardrail_ack']),
      branch_key: optional(text(32)),
      branch: optional(z.record(z.string(), z.unknown())),
      prompt: optional(text(32000)),
      run_label: optional(text(140)),
      reason: optional(text(400)),
      note: optional(text(1000)),
      evidence: optional(text(400)),
      confirmed_clean: optional(z.boolean()),
      decision: optional(z.enum(['continue','pause','accepted','changes_requested','rejected'])),
      criteria: optional(z.array(text(200)).max(20)),
      objective: optional(z.record(z.string(), z.unknown())),
      summary: optional(text(1000)),
    }),
  },
  tuning_ask: {
    desc: '发起跨分支协作提问、资源代取求助或升级人工确认。分支间协作一律向 to_branch="lead" 求助。严禁将选空机/机位排期/换机避让/拉镜像/纯 CPU 核验或内部脚本自设操作授权门禁升级问人类（此类请求会被服务端自动拦截退回，没空卡时平台后台会定时确认空卡并自动唤醒主控）。仅在确需改动最终业务目标/预算/外部私有账号时才允许向 to_branch="human" 提问，且必须用负责人 5 秒能看懂的三段大白话（【卡在哪】/【可选方案】/【主控建议】，禁堆脚本名/SHA/文件代号黑话）。工程类故障必须先自主修复并提供至少 2 项不同的 attempted_fixes 实测证据。人工待决事项必须由真人在 Web 端确认，禁止 MCP 代答。',
    schema: object({
      ...req,
      workflow_id: id,
      from_branch: text(32),
      to_branch: text(32),
      question: text(4000),
      kind: z.enum(['question', 'resource_fetch', 'network_blocked', 'conflict_arbitration', 'escalation']).default('question'),
      escalation_category: optional(z.enum(['engineering_blocker', 'business_decision', 'permission_required', 'resource_unavailable'])),
      resource_hint: optional(text(400)),
      attempted_fixes: optional(z.array(text(400)).max(8)),
    }),
  },
  tuning_answer: {
    desc: '回复跨分支提问或代取资源求助（可附带 artifact_refs 共享产物/文档路径）并自动唤醒等待方分支继续推进。',
    schema: object({
      ...req,
      workflow_id: id,
      wait_id: id,
      answer: text(8000),
      artifact_refs: optional(z.array(text(260)).max(10)),
    }),
  },
  tuning_dispatch_branch: {
    desc: '【主控派活专用】向指定已就绪的子任务分支（支持 DSH / Codex / AGY 及同事委派接手的外部/托管 CodexWeb）下发具体执行指令，自动携带当前目标版本与分支代次。当工作流存在子任务时，主控必须通过此工具派发实机探测、代码实现、压测与取证任务，严禁主控自己抢活。',
    schema: object({
      ...req,
      workflow_id: id,
      branch_key: text(32),
      prompt: text(32000),
      run_label: optional(text(140)),
      hypothesis: optional(text(400)),
      input_digest: optional(text(160)),
      change_summary: optional(text(400)),
      retest_reason: optional(text(400)),
      related_failure_id: optional(text(120)),
    }),
  },
  tuning_split_branch: {
    desc: '【主控自主分裂并行子任务】在父子任务开启允许分裂且未超过 max_splits 上限时，由主控拆分为多个正交无重叠的并行子任务，服务端强制校验范围去重、独立目录隔离与明确终止条件，并在「主负责人 + 所有已接受备选委派人」之间自动均分负载并下发首轮指令。',
    schema: object({
      ...req,
      workflow_id: id,
      parent_branch_key: text(32),
      shards: z.array(object({
        title: text(120),
        scope_contract: text(1000),
        termination_criteria: text(600),
        prompt: text(32000),
        preferred_servers: optional(z.array(text(120)).max(16)),
        harness: optional(z.enum(['dsh', 'codex', 'agy'])),
        assignee_member_id: optional(text(80)),
      })).min(1).max(8),
    }),
  },
  tuning_terminate_branch: {
    desc: '【主控终止/剪枝动态分裂子分片】仅允许主控自由剪枝自己通过 tuning_split_branch 动态分裂出的临时子分片（parent_branch_key != null）。严禁主控以 pruned_redundant / pruned_no_progress / aborted 擅自剪枝或取消负责人明确配置的一级主干子任务（parent_branch_key == null）；一级主干分支仅在自身目标全部真机实测通过并附带非诊断性证据后才可标记 outcome="converged"，后端对此实施硬拦截。',
    schema: object({
      ...req,
      workflow_id: id,
      branch_key: text(32),
      outcome: z.enum(['unspecified', 'converged', 'pruned_redundant', 'pruned_no_progress', 'aborted']).default('unspecified'),
      reason: text(600),
    }),
  },
  tuning_sync_compute_env: {
    desc: '【受保护算力凭据同步（零明文泄露）】将当前工作流所选候选算力池在 AgentMesh 资源池中的 SSH/堡垒机连接配置安全下发到分支工作目录 `.am-compute/`（生成免交互脱敏脚本 `am-ssh.mjs` 与 `.gitignore`，仅返回非敏感主机清单，绝不返回明文密码）。支持按分支或全分支按需刷新。',
    schema: object({
      ...req,
      workflow_id: id,
      branch_key: optional(text(32)),
      force: optional(z.boolean()),
    }),
  },
  tuning_report_milestone: {
    desc: '上报主控或子任务阶段进展、实测指标与 Token 消耗（支持完整 Markdown，推荐按 7 段规范格式汇报）；自动推进目标差距判定、达标后收敛快速探索分支，并同步写入原生团队任务阶段检查点（团队任务 > 进展）。',
    schema: object({
      ...req,
      workflow_id: id,
      branch_key: text(32),
      run_label: optional(text(160)),
      summary: text(8000),
      tokens_delta: z.number().int().min(0).max(50_000_000).default(0),
      has_progress: optional(z.boolean()),
      goal_achieved: optional(z.boolean()),
      diagnostic_only: optional(z.boolean()),
      metric: optional(z.record(z.string(), z.unknown())),
      config: optional(z.record(z.string(), z.unknown())),
      evidence_ref: optional(text(800)),
      expected_objective_version: optional(z.number().int().positive()),
      expected_branch_epoch: optional(z.number().int().positive()),
      session_id: optional(text(80)),
      session_url: optional(text(300)),
    }),
  },
  tuning_closeout_update: {
    desc: 'A2A 自动回填交付收尾进度（复现包镜像/源码/脚本/SHA256、独立复现证据、1–2 轮稳态复测草稿），免除人工手工填表。',
    schema: object({
      ...req,
      workflow_id: id,
      expected_objective_version: z.number().int().positive(),
      expected_candidate_id: optional(text(80)),
      expected_closeout_revision: optional(z.number().int().min(0)),
      owner_branch_key: optional(text(32)),
      repro_package: optional(z.record(z.string(), z.unknown())),
      independent_repro: optional(z.record(z.string(), z.unknown())),
      stability_check: optional(z.record(z.string(), z.unknown())),
      summary: optional(text(4000)),
    }),
  },
  tuning_closeout_complete: {
    desc: 'A2A 自动提交最终交付收尾成果（复现包完整性 + 独立复现 + 1–2 轮稳态复测），系统自动触发独立监管 Agent 开展 A2A 对抗验收核查，核验通过后供人工最终一键审阅验收。',
    schema: object({
      ...req,
      workflow_id: id,
      expected_objective_version: z.number().int().positive(),
      expected_candidate_id: optional(text(80)),
      expected_closeout_revision: optional(z.number().int().min(0)),
      owner_branch_key: optional(text(32)),
      repro_package: z.record(z.string(), z.unknown()),
      independent_repro: z.record(z.string(), z.unknown()),
      stability_check: z.record(z.string(), z.unknown()),
      summary: optional(text(4000)),
      auto_submit_delivery: optional(z.boolean()),
    }),
  },
  tuning_oversight_respond: {
    desc: '主控对独立监管提出的问题/纠偏警告/改进建议进行裁决回执与闭环（decision 支持 accept 采纳闭环、dismiss 附理由驳回、forward_to_branch 批准转发指定子分支整改）。非阻断警告/建议可直接闭环；阻断级（blocker）回应后自动触发独立监管复核。',
    schema: object({
      ...req,
      workflow_id: id,
      finding_id: text(64),
      decision: z.enum(['accept', 'dismiss', 'forward_to_branch']).default('accept'),
      response: text(1200),
      target_branch_key: optional(text(32)),
    }),
  },
  tuning_dual_send: {
    desc: '【双核对抗审计 · 非阻塞插消息送审/反馈】开发方（目标模式下无需停机）达到阶段里程碑时向审计方（to="audit"）送审；审计方核查后向开发方（to="dev"）实时插话反馈整改意见或给出结论（verdict="fix"|"pass"|"blocked"）。跨同事隔离容器与同账号双核均支持，自动记录双边对抗台账并实时 steer 送达对方会话，审计不耽误开发。',
    schema: object({
      ...req,
      workflow_id: id,
      to: z.enum(['audit', 'dev']),
      message: text(32000),
      verdict: optional(z.enum(['fix', 'pass', 'blocked'])),
      steer: optional(z.boolean()),
      summary: optional(text(400)),
    }),
  },
};

export const workflow = [
  '私人或与团队任务无关的对话留在本地。用户明确要求团队工作后，直接调用只读工具查看授权项目、派发和交接；查询无需另问是否加入组织，也不会提交对话。',
  '什么时候提醒任务归属：仅在新会话首条消息明确交办团队执行工作，或该会话首次启动明确的团队工作 Goal 时评估一次。部署、压测、要求分析仓库后实际执行等按语义判断。闲聊、问候、个人旅行、知识问答和归属不明时跳过。已关联、已有明确归属、已经提醒或已选择私人的会话跳过。普通后续轮次和 Goal 自动续跑不重复提示。',
  '符合条件时用稳定会话标识查询 session_status，查明确未关联后只读调用 org_context。优先用一次原生单选提问提供「领取或关联已有任务」「新建团队任务并关联」「保持私人」。候选展示 TASK 编号和标题，无候选时提供新建或保持私人。没有原生提问时用一次简短文字给选项。跳过、取消或保持私人时不提交；用户确认具体动作后才创建、领取或关联。查询异常时保留当前会话并说明无法确认归属。',
  '创建团队任务先调用 project_list({})。项目是任务的归属，项目名和任务标题分别填写。只有一个可写团队项目时将它作为拟发布位置；多个时显示项目名称供选择，同名时附负责人和目标，用户选中后由 Agent 使用工具返回的 ID；没有时告知需由项目维护者授权，并保留草稿。任何情况都不要要求员工提供 UUID。',
  '需要补齐信息时用一次原生提问调用，把所有缺失字段分别作为 questions 数组的条目。每个字段有独立 ID 和填空或选项。已提供的内容直接带入，禁止把多个字段塞到同一个文本框或逐个弹窗。发布确认也可以作为本表单的一项，员工明确选择按完整表单发布即可。跳过或取消不发布。',
  '优先使用当前客户端的原生交互提问。任务选项展示编号和标题。发布确认展示归属项目、可见范围和标准工作关联。标准用途包括选定产物、阶段进展与交接归档、日报、Wiki 草稿、工作记忆。',
  '当前客户端或会话模式无法使用交互提问时，在聊天中询问并等待用户回答。只询问缺失或冲突的信息。用户已经给出明确选择和授权时，直接按授权办理。',
  '员工明确发布、认领或接手任务时，直接调用对应工具，服务端自动建立本人工作关联，无需逐项确认用途。使用客户端提供的稳定会话标识。显式加入已有工作会话时使用 session_attach，按情况接续执行。',
  '员工指定接续自己在网页认领的 TASK-编号时，查任务的现有执行和检查点，调用 run_join 获取当前会话的上报关联，同一执行无需再次认领。有实质进展、阻塞或本轮结论时由 Agent 提交检查点。',
  '查看有无待接新任务：先调用 org_context({})，按 claimable_tasks 和 pending_handoffs 分开列出待领取、待接手；两个列表为空才表示当前范围无待办。分页用 task_search 的 filters.claimable 与原游标。若工具失败，说明查询失败及错误，不把失败当作空清单。',
  '员工说「看看有没有活」「接下分给我的工作」时，先用 org_context 的待办清单找候选。可选参数没有真实值时省略或传 null，不构造项目 ID、绑定 ID 或分页游标。',
  '只上传当前任务获授权的摘要与选定成果，不带入其他会话内容。关键进展、阻塞或准备回复本轮成果时用 run_report；达到整体验收要求才用 task_submit。',
  'Skill 检索全员资料可用 org_knowledge_search、knowledge_browse、org_memory_recall。保存已授权共享的独立经验用 org_knowledge_write，索引重试用 org_memory_retain。任务会话也可调用，不传任务标识。',
  '浏览部门已发布知识及目录时用 knowledge_browse。发布 Wiki 或复盘前向用户确认部门全员可见。',
  checkpointLanguage,
  '用户提到当前任务已推送 GitHub，或 Agent 核对完成推送时，立即取得仓库、完整 SHA、带时区的 Git 提交时间，提交 run_report.git_commits。已验证的节点、容器、宿主卡号和证据目录写 checkpoint.execution_context。成果和任务用一次上报，工作记忆由后台派生。缺证据只记待核对项，无人值守时保留阻塞并继续独立阶段。每个实质阶段直接上报，收到回执后再推进下一阶段。',
  '阶段总结、换人交接和成果送审沿用各工具说明中的统一总结格式。完整模板见 '+taskSummaryTemplate.uri+'。交接前写清接手后第一步和验收条件。',
  '写操作超时用原请求键查 operation_get。恢复上下文先用稳定会话标识查 session_status。原会话已有可上报绑定时继续用原 binding_id、run_id、epoch 和 generation，无需重新认领。换终端可用 knowledge_search 找任务线索，再用 task_get 核对最新状态。',
].join('');
