type Setup={
  memberId?:string;
  mcpUrl?:string;
  existingMcp?:boolean;
  credentialFile?:string;
  bundledMcp?:boolean;
};

export function onboardingPrompt({memberId,mcpUrl,existingMcp,credentialFile,bundledMcp}:Setup){
  const identity=memberId?'员工账号 '+memberId:'当前员工账号';
  const credential=credentialFile?[
    '浏览器在复制本提示词时下载了 '+credentialFile+'。在同一台电脑上通过文件路径使用它，将其移到当前用户专用目录。',
    '本机脚本可读取必要字段，传递文件路径即可。凭据值不出现在工具调用参数、终端输出、回复、日志或截图。',
    bundledMcp?'该私有 JSON 的 mcp_url 用于 MCP，memory 用于工作记忆。校验文件的 member_id 与签发账号一致。':
      '此文件只含工作记忆凭据。MCP 认证应复用当前客户端已生效的 AgentMesh 配置，缺少 MCP 时请告知需要补签该用途。',
  ].join(' '):existingMcp?'从当前客户端生效的 agentmesh 或旧名 team_hub 条目读取原有连接凭据。工作台入口为 '+mcpUrl+'。':
    '本次签发的完整 MCP 地址如下，只写入当前客户端的私有配置。\n'+mcpUrl;

  return `请实际为当前会话所在的客户端完成 AgentMesh ${credentialFile?'团队接入与工作记忆':existingMcp?'会话续传适配升级或补装':'MCP 接入与会话续传'}，并向我交付验证结果。目标账号为${identity}。

1. 锁定唯一客户端。先用当前宿主的会话元数据、实际入口或运行时设置确认客户端产品、版本、操作系统、用户配置目录及默认新会话入口。机器装有某可执行文件本身不足以确认宿主。Codex 会话只安装 Codex 自己的 MCP 和钩子。DSH 会话只安装当前 DSH 实例的 MCP 插件与续传模块。ZCode 会话只安装 ZCode 自己的 MCP 和钩子。其他 Agent 的配置、私用 Profile、进程和插件均在本次范围之外。宿主证据不足时先询问我正在用哪个客户端，再写入配置。

2. 盘点生效配置并去重。只检查上述客户端的用户、工作区和日常新会话团队配置。以工作台入口、员工账号、配置作用域为准，核对现有 agentmesh 或旧名 team_hub，以及续传模块、钩子和工作记忆。已经通过自检的同账号组件直接复用，缺哪项补哪项，已失效的同账号凭据原位更新。对同一生效作用域将重复条目合成一份，将旧名原位迁移，保留插件条目 ID 及持久 state_dir，更新本作用域内相关工具允许列表。版本支持且配置一致的钩子按事件、执行器、绝对路径和参数去重，其它插件和用户钩子保留。发现不同账号、工作台或明确的私用与团队隔离时，请用户只确认冲突项。先备份目标配置，用对应格式解析和合并，保留其他键值、权限、已落盘的补传队列及已有 task_intake 设置。

${credential}

3. 安装尚缺组件并核对续传适配版本。MCP 使用 agentmesh 名称和 Streamable HTTP，可在客户端支持且确知身份时设置 X-AgentMesh-Client。续传包从已核对的 MCP 工作台同源 /api/v1/integrations/session-resume 下载，使用当前有效的 MCP Bearer 或从签发地址路径取出 MCP 令牌作为 Bearer。保持 HTTPS 证书验证且禁止重定向，核对 Content-Digest 的 SHA-256 后再解压。阅读 README.md 的共用配置和唯一目标客户端段落，略过其它客户端的安装步骤。新配置启用 task_intake: "focused"，沿用已有的明确设置。
   旧版续传即使接口自检成功，也应与新版包核对。更新前备份现有适配脚本，确认实际入口使用的安装路径，确保没有正在执行的钩子，再原位更新包内脚本。保留 resume.json、令牌、记忆凭据、state_dir、待补报队列和既有会话关联。同路径、同参数的生效钩子可直接复用。发现本地定制改动时，先确认合并方式，保留用户改动。已与新版文件一致时跳过复制。DSH 这类常驻载入模块的宿主按本机能力重载后验证。
   - 当前宿主是 Codex 时，合并该入口的原生 MCP 配置和 SessionStart、UserPromptSubmit、PostToolUse、Stop 原生钩子。SessionStart 必须覆盖 resume 和 compact。Node.js 22+ 及路径按本机平台适配。
   - 当前宿主是 DSH 时，在该实例实际生效的团队 Profile 合并 @deepseek-ai/dsh-mcp-client 与 dsh.mjs。核对 DSH_HOME、启动参数、额外 patch、插件启用和默认新会话 Agent 预设。仅检查当前入口和该实例日常使用的团队 Profile，排除覆盖层重复配置。Windows 原生与 WSL、桌面与独立 Web 实例各自核对，不能用另一个入口的结果代替当前入口。PTC 或工具搜索模式用本预设的原生方式发现工具。
   - 当前宿主是 ZCode 时，只在该入口合并原生 Streamable HTTP MCP，并按实际版本在「设置 → Hooks」或生效的 ZCode 插件配置中添加对应事件。支持 process 时使用 Node 绝对路径和独立参数数组。
   - 其他宿主只按已确认的原生能力接入 MCP，续传或记忆适配没有验证路径时标为待验证。
${credentialFile?'   工作记忆使用同一份凭据文件的绝对路径。Codex 或 ZCode 写入实际钩子读取的 resume.json 的 memory_file，DSH 写入当前模块 config 的 memory_file。有效的同账号记忆配置保留，已有内联工作记忆迁移时只替换 AgentMesh 这段。保留个人记忆和私用配置。':''}

4. 从实际入口重载、排障并重测。先检查 TOML/YAML/JSON 语法、文件权限、绝对路径、Node 运行时、有效 Profile 及工具可见性。用当前客户端支持的方式重载。401 核对有效令牌及员工，403 核对入口与授权，TLS 检查证书信任、时间和代理。新会话看不到工具时，核对默认团队预设、配置覆盖、重复服务、插件开关、工具过滤和进程重载后重测。仅重启当前实例；涉及进行中任务、当前宿主进程或信任弹窗时先保存脱敏检查项，只在确需用户操作时提示，然后继续验证。

   Codex 用同一配置的 /hooks 或 hooks/list 核对 AgentMesh 的四个钩子均已启用，信任状态为 trusted 或 managed。出现 untrusted 或 modified 时，请本人审阅并信任对应定义，再复查状态。此时 MCP 可查任务，自动补报仍待启用。verify.mjs 返回成功只代表接口自检通过。

5. 原生新会话做只读验收。从同一日常入口新开团队会话，让原生 Agent 发现并调用 org_context，确认 member.id；可取得会话 ID 时用实际原生会话 ID 调用 session_status，并核对对应钩子或续传模块确实加载。确认未绑定的新会话为空属于正常。verify.mjs 可补验接口，但原生工具可用性以该入口实际回执为准。${credentialFile?'使用包内 verify.mjs，仅传当前客户端名和配置路径，核对 memory.state=connected、memory.hindsight 和命中数。DSH 如需临时自检 JSON，由本机脚本从当前生效配置读取字段写入本人可读的临时文件，验证后清理。只有 DSH 自带运行时时，可用原生 MCP 验证工具，另让本机脚本从该文件读取 recall_url、token 和 member_id，使用 Authorization Bearer 和 x-hub-memory-member 请求头发送合成只读查询并核对返回账号及后端状态。只用合成查询，零命中可正常，后端可用以 available 为准。':'测试限合成内容与只读查询。'}配置未通过时恢复自己的备份，并标清具体障碍。

6. 向我报告结果。列出目标客户端、实际验证入口、复用或合并了哪些配置、哪些新装，以及 MCP 原生调用、续传加载${credentialFile?'、记忆认证和后端状态':''}分别通过还是待验证。说明需要我完成的重启或信任动作。告诉我如何开始使用，例如「看看有没有待领的团队任务」或「继续 TASK-编号」。工作记忆只随获授权的团队任务关联使用。回复只包含验证状态和使用说明。`;
}
