# 团队工作台会话续传适配

适用于团队工作台 1.1.0 及以上版本。原来的 Agent 和已签发 MCP 地址继续使用。只对已经授权关联并拥有当前上报权的团队任务处理检查点。客户端需要一次性启用下列续传适配。

## 共用配置

把适配包解压到员工自己的固定目录，并准备一个仅本人可读的 `resume.json`。填写从工作台复制的现有 MCP 完整 HTTPS 地址和本机持久目录。状态目录应位于员工本机，且关机重启后仍可读。

```json
{
  "mcp_url": "https://工作台域名/mcp/员工原有令牌",
  "state_dir": "/员工自己的持久目录/team-hub-resume"
}
```

实现使用 Node.js 22 及以上自带的模块。DSH 适配运行在 DSH 的 Node.js 进程内。Codex 和 ZCode 钩子可使用本机已有的 Node.js。

## 升级已安装的适配

在工作台进入「MCP 接入 → 升级或补装续传适配」，把提示词交给日常使用的 Agent。它会复用现有 MCP 令牌，从同源下载并核验适配包。旧包已经解压在员工本机，发布新版后仍需在原客户端执行一次升级。

用现有安装目录及持久状态目录。检查本地定制差异并先备份旧脚本，再更新适配包自带的文件。保留 `resume.json`、记忆凭据、原有钩子配置、会话关联和补传队列。钩子命令和参数保持相同时，可核对并继续使用原有信任状态。常驻宿主按其支持的方式重载。升级后自检应返回 `adapter_version: "1.1.1"`。

Windows 和 macOS 使用同一适配包。按真正托管会话的客户端选择配置目录和 Node.js 可执行文件的绝对路径。Windows 原生应用与 WSL 的配置目录各自独立。Windows 本地目录使用本人专用的位置与 ACL，macOS 使用仅本人可读的文件和目录权限。含空格、反斜杠或中文的路径按各客户端的配置语法处理，重新打开应用后核对原生工具和钩子都能运行。

## Codex 和 ZCode

保留已有钩子和 MCP 配置，在团队工作使用的客户端配置中追加 `SessionStart`、`UserPromptSubmit` 、`PostToolUse` 和 `Stop`。每个事件使用相同命令。第二个参数在 Codex 中是 `codex`，在 ZCode 中是 `zcode`。将文件名改成解压后的绝对路径。

```json
{
  "hooks": {
    "SessionStart": [{
      "matcher": "startup|resume|compact|clear|fork",
      "hooks": [{"type":"command","command":"node \"/适配目录/hook.mjs\" codex \"/适配目录/resume.json\"","timeout":30}]
    }],
    "UserPromptSubmit": [{
      "matcher": "*",
      "hooks": [{"type":"command","command":"node \"/适配目录/hook.mjs\" codex \"/适配目录/resume.json\"","timeout":30}]
    }],
    "PostToolUse": [{
      "matcher": ".*(agentmesh|team_hub).*run_report$",
      "hooks": [{"type":"command","command":"node \"/适配目录/hook.mjs\" codex \"/适配目录/resume.json\"","timeout":30}]
    }],
    "Stop": [{
      "matcher": "*",
      "hooks": [{"type":"command","command":"node \"/适配目录/hook.mjs\" codex \"/适配目录/resume.json\"","timeout":30}]
    }]
  }
}
```

Codex 使用用户或团队工作区的原生 `hooks.json`。Windows 原生 Codex 若支持 `commandWindows`，可为每个钩子设置 Windows 专用命令，例如 `& "C:\Program Files\nodejs\node.exe" "C:\团队 适配\hook.mjs" codex "C:\团队 适配\resume.json"`。示例是 PowerShell 命令，写进 JSON 时要转义反斜杠和引号，并通过 `/hooks` 核对和信任实际配置。

在托管团队会话的同一 Codex 配置中，用 `/hooks` 审阅 AgentMesh 的 `SessionStart`、`UserPromptSubmit`、`PostToolUse` 和 `Stop`。四个钩子都要启用，并显示 `trusted` 或 `managed`。使用 App Server 的宿主可用 `hooks/list` 查看 `trustStatus`。看到 `untrusted` 或 `modified` 时请本人审阅并信任对应定义，然后复查。MCP 和 `verify.mjs` 自检成功仅表示连接可用。

`SessionStart` 在恢复或压缩后重新核对原会话的上报许可，并恢复任务上报上下文。如果首个结束的团队轮次缺少检查点和上报回执，`Stop` 最多让 Codex 复核一次。只在有当前任务可共享的实质进展时提交，纯问答或私人轮次直接结束。网络断开时，已经生成的合法检查点仍由本地队列保留，连接恢复后按原请求键补传。

ZCode 在「设置 → Hooks」添加对应事件，优先用 `process` 执行器。`command` 填本机 Node.js 的绝对路径，`args` 是三项数组，依次为 `hook.mjs` 的绝对路径、`zcode`、`resume.json` 的绝对路径，无需在数组元素内额外加引号。也可从插件的 `hooks/hooks.json` 使用相同的 `process` 执行器。钩子字段与版本见 [Codex Hooks](https://learn.chatgpt.com/docs/hooks) 和 [ZCode Hooks](https://zcode.z.ai/en/docs/hooks)。更新后按客户端要求启动或恢复会话。

迁移旧配置时，保留原有 URL、认证和续传状态目录，更新原有 PostToolUse 匹配规则并加载新版适配，再从日常入口验证。

## DSH

先确认日常入口实际使用的 `DSH_HOME`、启动 Profile 和默认新会话预设。适用时用 `dsh --profile <实际名称> --dump-config` 检查组合结果，带上实际启动的额外 `--patch`，并避免打印含令牌的输出。桌面和 Web 优先用当前版本提供的插件管理入口。CLI 的用户级 `cordis.patch.yml` 可覆盖同一 DSH_HOME 下的多个 Profile，只有这些 Profile 都用于团队协作时才放到共享层。将 MCP 与续传模块合并到生效配置。已有 `serverName: team_hub` 时可复用原条目和 URL，把服务名及该预设下的工具允许列表迁移至 `agentmesh`。续传适配兼容两种工具前缀。将模块和状态目录换成本机绝对路径。

```yaml
- insert:
    - id: agentmesh-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: agentmesh
        transport: streamable-http
        url: "https://工作台域名/mcp/员工原有令牌"
    - id: team-hub-session-resume
      name: /适配目录/dsh.mjs
      config:
        mcp_url: "https://工作台域名/mcp/员工原有令牌"
        state_dir: "/员工自己的持久目录/team-hub-resume"
```

保存后按客户端原生方式重新加载插件，必要时安全重启实际托管会话的 DSH 进程。从日常入口用默认团队预设新开一个会话，让它实际调用 `org_context`。如果工具已经注册但新会话仍看不到，检查该预设的工具可见性、允许列表及权限。PTC 预设通过其生成的工具 SDK 调用，原生预设通过 `mcp__agentmesh__org_context` 调用。核对续传模块已启用，需要时从同一入口恢复测试会话。用 headless 测试有助于定位问题，桌面或 Web 的结果应各自在原生入口确认。

## 可选的任务接入提示

在 `resume.json` 或 DSH 续传模块的 `config` 增加 `task_intake: "focused"`。当本机发现当前未关联会话提出了明确的团队任务请求、包含 TASK 编号的接续请求，或在指定算力等目标上实际部署、压测、回归时，适配器只读获取本人待办，提示 Agent 一次性让员工选择使用待办、新建任务或保持私人。判断在本机进行，仅凭当前消息。工作台不会收到判断用的聊天内容、命令或服务器凭据。没有可选待办时可由员工决定是否新建。服务离线或已找回原绑定时跳过新任务提示。一次提示的状态保存在本机，恢复和上下文压缩不重置它。

明确只用于团队工作的配置可将 `task_intake` 设为 `"team"`，另外提示未关联的新 Goal。使用 `"off"` 或省略时关闭这类提示。私人专用配置可以不加载团队 MCP 和适配模块。三种设置都由员工确认具体的创建、领取、接续与共享动作。

## 只读自检

配置后用现有 Node.js 运行自检。客户端名为 `codex`、`dsh` 或 `zcode`。如果已知原生会话 ID，将它放在最后一个参数，以便检查真实绑定。

```bash
node verify.mjs codex /适配目录/resume.json [原生会话ID]
```

自检读取 `org_context` 和 `session_status`。它验证令牌和恢复查询接口，随后在现有 Agent 中核对钩子或模块已加载。DSH 仅使用内置 Node.js 时，可通过原生 MCP 调用相同的只读工具。

## 团队工作记忆

在工作台签发「工作记忆召回」令牌。点「下载凭据并复制安装提示词」，把提示词交给同一台电脑上的 Agent。将下载的凭据文件移到本人私有目录，再把绝对路径填入已有 `resume.json` 或 DSH 续传模块 `config` 的 `memory_file`。内联 `memory` 配置仍兼容，有 `memory_file` 时使用该文件。MCP 与记忆令牌必须属于同一员工。`verify.mjs` 报告记忆连接及 Hindsight 状态，只有 `memory.state=connected` 表示记忆接口通过认证。验证不提交任务或写入记忆。

自动召回仅在当前任务具有有效团队执行关联且已授权记忆派生时执行。请求只含已有的任务标题和任务 ID。原始聊天、私用会话、命令和凭据不进入请求。单个绑定和执行代次最多每 15 分钟尝试一次，结果为空或后端不可用时继续原任务。后台用获准的任务检查点更新 Hindsight。需要主动查找以往任务时，仍可用团队 MCP 的 `knowledge_search` 查询有权查看的资料。

## 如何接续

- 原会话继续使用原任务、绑定和执行代次。续传会核对服务端报告权限，自动补交已落盘的检查点。管理台收到回执前，进度保留在本机 `pending`。
- 旧会话若从未传过原生会话 ID，对 Agent 说「把当前会话接回 TASK-编号，并用当前会话标识补齐旧绑定」。保持原有共享范围，由 Agent 核对后更新现有绑定。
- 换电脑或新开聊天时，在 Agent 中说「继续 TASK-编号」。确认旧端和远端作业状态后，把新会话关联同一任务并替换旧上报关联。
- 已撤回、代次已变化或当前会话不再有权限的摘要留在本地 `paused`，由员工核对。没有上传聊天正文和登录凭据的步骤。
- 长任务在断电前应及时写入阶段检查点。未生成任何检查点时，从管理台最后一次确认的进展接续。
