# AgentMesh

AgentMesh 是供 Codex、DeepSeek Harness 等客户端使用的团队协作工作台，提供任务认领和交接、检查点、产物、审核、知识库、日报和仓库看板。

本仓库的初始版本取自 2026-11-26 核验的线上 **1.3.38**。当前发布快照为 2026-12-14 上线的 **1.3.97**。随发布目录提供的文件可以在仓库根目录用 `sha256sum -c RELEASE-MANIFEST.sha256` 验证。

- `apps/web` 是 React / TypeScript 控制台，`dist/web` 是本次上线的构建产物。
- `apps/api` 和 `apps/worker` 提供 Web、MCP 与后台任务。共享业务逻辑、数据库迁移与契约位于 `packages`。
- `integrations/session-resume` 提供客户端会话续传适配。
- `deploy` 包含环境变量模板、部署脚本和 systemd 模板。线上正在使用的 systemd 单元归档在 `deploy/production-systemd`，历史版本切换脚本归档在 `deploy/releases`。
- 部署与恢复流程见[运维手册](docs/runbooks/运维手册.md)，工具输入见 [MCP 契约](docs/contracts/mcp-tools.json)。

## 开发与构建

线上使用 Node.js 24.20.0，依赖以 `package-lock.json` 为准。

```bash
npm ci --include=dev
npm run typecheck
npm test
npm run build
```

线上凭据、数据库、用户文件、仓库镜像、日志及第三方运行环境按各自部署和备份流程维护。
