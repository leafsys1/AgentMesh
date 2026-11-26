import { useState } from 'react';
import { Link, copy } from './core';
import {ReadingHeader} from './reading-workspace';
import type { ReactNode } from 'react';
import './help.css';

const sections=[
  ['architecture','系统交互图'],
  ['connect','接入和自检'],
  ['tasks','建任务、领任务、交接'],
  ['resume','长任务、断线和续传'],
  ['memory','工作记忆与知识'],
  ['delivery','产物、送审与日报'],
  ['resources','计算资源和 GitHub'],
  ['troubleshooting','定位问题'],
] as const;

function GuideSection({index,children}:{index:number;children:ReactNode}){
  const [id,title]=sections[index];
  return <section className="panel guide-section" id={id}><header><h2>{title}</h2></header>{children}</section>;
}
function Example({children}:{children:string}){
  const [status,setStatus]=useState('');
  return <blockquote className="guide-example">
    <span>{children}</span>
    <button type="button" className="button small" onClick={()=>void copy(children).then(()=>setStatus('已复制'),()=>setStatus('请选中示例复制。'))}>复制示例</button>
    {status&&<small role="status">{status}</small>}
  </blockquote>;
}

function Architecture(){
  const route=(steps:Array<[string,string]>)=><ol className="guide-flow">{steps.map(([name,detail])=>
    <li key={name}><strong>{name}</strong><span>{detail}</span></li>)}</ol>;
  return <>
    {route([['员工与本地 Agent','自然语言、Goal、文件与 Git'],['AgentMesh MCP','组织令牌、任务绑定、上报回执'],['任务库与工作台','进展、产物、资源、仓库和看板']])}
    {route([['续传插件','轮末补传、原会话恢复'],['AgentMesh 记忆入口','按绑定和任务权限过滤'],['Hindsight','召回授权摘要和交付证据']])}
    {route([['Hindsight 来源记录','与原任务检查点关联'],['后台 Worker','定时检查、核对授权和现有记录'],['成果与资源看板','回补缺失记录，保留既有修改']])}
    <p>Agent 通过 MCP 向任务库提交证据。后台把同一检查点的授权摘要写入 Hindsight。续传插件按任务向记忆入口召回，Worker 定时从对应记忆来源核对缺失的看板记录。</p>
  </>;
}

export function HelpPage(){
  return <>
    <ReadingHeader description="平台与 Agent 操作手册"/>
    <div className="guide-layout">
      <nav className="panel guide-nav" aria-label="手册目录">{sections.map(([id,title])=><a href={'#'+id} key={id}>{title}</a>)}</nav>
      <div className="guide-content">
        <GuideSection index={0}><Architecture/></GuideSection>
        <GuideSection index={1}>
          <ol>
            <li>在 <Link to="/access">MCP 接入</Link> 签发组织令牌，保留默认勾选的双令牌选项。在接入电脑上点「下载凭据并复制安装提示词」，把提示词发给当前 Agent。</li>
            <li>Agent 先识别当前客户端，复用已生效的同账号配置，只补齐缺项。让它从你日常的团队入口新开会话，验证账号、MCP 工具和会话续传。</li>
            <li>自检会单独报告工作记忆的连接和后端状态。未绑定任务时，零命中可以是正常结果。查看 Agent 报告的待验证项，再按它给出的步骤开始使用。</li>
          </ol>
        </GuideSection>
        <GuideSection index={2}>
          <p>查待办只读。Agent 会列出可领任务和待接手交接。说明要接哪项后，Agent 才认领或接手并关联当前会话。</p>
          <Example>看看有没有发给我的活，有几项就列出来。我选定后你接着做。</Example>
          <Example>在推理平台项目发个团队任务，给新同事补一份部署验收清单，要求把启动、健康检查、回滚都写清楚。按项目成员可见发布。</Example>
          <p>项目信息、验收项或指派对象有歧义时，Agent 可把缺项放在一次问答里。若已在网页认领，点「复制 Agent 接续指令」发给 Agent，沿用原执行。</p>
          <p>待领取任务可由任务创建者或项目维护者重新指派。进行中的任务先核对旧执行与外部作业，再发起交接，由接手人确认。</p>
          <p>交接前让 Agent 报告执行已暂停并保留会话关联。如果之前停用了上报，请先明确授权恢复该关联，再发起交接。</p>
          <Example>刚建的部署清单先派给项目同事。已经启动的那项把停在哪里、证据、接手后的第一步整理好，再交给他。</Example>
        </GuideSection>
        <GuideSection index={3}>
          <p>开始长任务前，先把当前会话和明确的团队任务关联。Agent 在有阶段进展、阻塞或轮末结论时向任务上报摘要。工作台「进展」会显示执行者、来源、阶段及下一步。</p>
          <Example>继续 TASK-编号。先看最近检查点，再自主完成验收清单。每完成一个能核对的阶段就留进展。遇到需要我决策的变更时暂停。</Example>
          <p>断网或关闭客户端后，重开原会话。适配器查已有绑定和最新检查点，联网后补发本机待传记录。任务转交或权限变化的旧记录会停在待核对队列。换会话时提供任务编号，让 Agent 查状态后接续。</p>
          <p>Windows DSH 0.2.1-rc.3 的隔离验收中，执行员领取「验收部署回滚清单」后模拟上报中断。重新打开原会话后，「进展」出现断开期间的轮末摘要，执行代次沿用原记录。</p>
          <p>使用客户端的 Goal 或自主运行模式时，关联任务和执行条件仍然适用。阶段上报依赖 Agent 产生有效摘要。核对外部作业的状态后再恢复执行。</p>
          <p>AgentMesh 的工具说明和续传插件会注入上报要求。Goal 运行中，每个有证据的阶段直接上报通用检查点。轮末插件可补传，网络异常时保存在本地队列。无人值守遇到缺证据、权限或任务归属不清时，将对应事项标记为待核对，继续处理明确且独立的步骤。</p>
          <Example>继续当前团队任务，可以自主做已明确的部分。每完成一个可验证阶段就同步证据、结果和下一步。需要我判断或授权的项目先记阻塞。</Example>
        </GuideSection>
        <GuideSection index={4}>
          <p>已获授权的任务检查点会在后端派生工作记忆。索引是异步的，可在「知识」核对来源和索引状态。在新的已关联轮次中，续传适配器按任务范围和节流策略召回。跨成员查阅还需发布或明确授权该来源。</p>
          <p>打开 <Link to="/logs/mcp?view=memory">日志查看 → 工作记忆</Link>，按成员、动作或结果核对写入、召回和撤回。Hindsight 接收与索引完成分别记录。召回日志列出总命中与语义命中数。</p>
          <p>定时回补只针对已有任务检查点和已索引的授权来源。后台核对原始交付记录，再补齐缺失的仓库提交、自动归档和资源观察，结果显示为「后台回补」。日报和知识按日期整理授权来源。</p>
          <Example>继续做这项验收。先参考上次的结论，告诉我哪个条件需要先核对。</Example>
          <p>逐轮上报和旧版自动日报请在 <Link to="/task-logs">任务检查点</Link> 按日期查看。在知识页选择「新建知识」，可手工保存草稿，或让 Codex 整理所选日期的授权记录。</p>
          <p>普通私人会话留在客户端。需要团队可见的结论时，请 Agent 提交带证据的 Wiki 草稿并选择「当前任务受众」。作者可发布自己的任务草稿，发布后由能访问原任务的成员查看。</p>
          <Example>把刚才验证的回滚要点整理成团队 Wiki 草稿，引用本任务的验收清单，留给项目维护者核对。</Example>
        </GuideSection>
        <GuideSection index={5}>
          <p>让 Agent 提交选定的正文或文件，平台会记录产物版本。验收时，Agent 使用这些版本逐项引用证据，再提交审核快照。检查点用于记录工作过程，审核状态在任务详情核对。</p>
          <Example>把这份 Markdown 验收清单保存为任务产物。核对完每条验收要求后，引用已提交的产物版本送审。还有缺项就列给我。</Example>
          <p>需要跨任务总结时，让 Agent 汇总指定日期的检查点，在「日报」生成个人日报草稿。项目日报需要该项目的审核者或维护者权限。网页可以继续编辑或发布，每天北京时间 18:00 自动整理个人日报，手动也可使用 智能整理。没有授权工作来源时，手动生成失败会在站内通知说明原因。</p>
          <Example>把我今天在这个项目的工作整理成日报草稿，保留已验证、阻塞和下一步。</Example>
          <Example>查一下今天的日报草稿。打开最新一份核对来源，修改“下一步”后给我预览。我确认后再发布。</Example>
        </GuideSection>
        <GuideSection index={6}>
          <p>在任务检查点里补充目标节点、容器、工作目录、证据目录和实际卡号。已上报的节点和卡会出现在「计算资源」的观察记录。登记资源台账由管理员执行，预约有独立的时间与卡号记录。</p>
          <p>让 Agent 在检查点或验收送审时附上已推送的 GitHub 提交。提供仓库、完整 SHA、提交日期及分支，平台在「仓库看板」关联员工、任务和提交链接。</p>
          <Example>把这轮实际使用的节点、容器、卡号和结果目录记下来。代码已推送，把当前 GitHub 提交版本也挂到任务上。</Example>
          <p>已关联任务中，用户提示或 Agent 的最终答复明确写出已推送的 GitHub 完整提交链接时，续传插件可在轮末登记。公开仓库可查提交时间，私有仓库请让 Agent 从有权限的本地仓库取得 Git 提交时间。链接或日期有缺项时，先记录待核对。</p>
          <Example>继续这项任务。我刚把代码推送到 GitHub。用当前仓库核对提交 SHA 和 Git 提交时间，把提交同时关联到任务和工作记忆。</Example>
          <Example>帮我查看这个项目的计算卡预约。我需要明天下午两点到四点使用节点 A 的 0 号卡，请先查冲突再登记。</Example>
          <h3>成果和资源如何进入平台</h3>
          <div className="table-scroll"><table className="table"><thead><tr><th>页面</th><th>自动记录或生成</th><th>由 Agent 或成员触发</th></tr></thead><tbody>
            <tr><td>产物</td><td>获授权的阶段进展与交接检查点归档为 Markdown</td><td>提交选定文档、文件和链接，保存新版本</td></tr>
            <tr><td>知识</td><td>从检查点派生工作记忆，每天 19:00 按任务整理中文知识草稿</td><td>提交知识、确认发布或共享给同事</td></tr>
            <tr><td>日报</td><td>到达配置时间后整理已授权的检查点为日报草稿</td><td>用 Codex 整理，编辑和发布</td></tr>
            <tr><td>计算资源</td><td>从检查点提取节点、卡号和设备映射</td><td>登记与核对台账、预约卡位、确认释放</td></tr>
            <tr><td>仓库看板</td><td>汇总检查点或送审中已提交的 GitHub 版本</td><td>选定真实仓库、提交 SHA 和日期，维护项目仓库</td></tr>
          </tbody></table></div>
        </GuideSection>
        <GuideSection index={7}>
          <ul>
            <li><strong>只读查询没有待办</strong>　核对当前令牌的账号，以及任务是否已被领取或指派给其他人；进行中任务按编号查。</li>
            <li><strong>新会话缺少工具</strong>　在「日志查看」核对令牌接入和工具请求，检查启动的是已配置的 Profile，并重新连接 MCP。</li>
            <li><strong>进展没有出现</strong>　先让 Agent 检查当前会话绑定、上报权和本机待传状态；有回执后再刷新任务的「进展」。</li>
            <li><strong>能连记忆但查不到结果</strong>　核对任务绑定、索引状态和相关项目的读取权限。新检查点入库后，等下一次满足节流条件的召回。</li>
          </ul>
          <Example>这轮的仓库版本没有出现在看板。请先确认我正在执行哪个团队任务、是否收到上报回执，以及该提交的 URL、完整 SHA 和时间。只补有证据的记录。</Example>
          <Example>重连后请查原任务最新检查点和待补传记录，核对远端作业是否已经完成，再决定从哪里继续。</Example>
        </GuideSection>
      </div>
    </div>
  </>;
}
