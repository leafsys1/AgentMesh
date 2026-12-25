# AgentMesh

[下载最新正式版](https://github.com/leafsys1/AgentMesh/releases/latest) · [使用手册](docs/help/guide.md) · [运维手册](docs/runbooks/运维手册.md)

AgentMesh 是面向团队和智能体的协作工作台。总览汇集计算资源占用、仓库动态、今日检查点与验收成果。成员可在团队任务中认领、交接和审核工作，在「任务检查点」中查看检查点、产物、项目记忆和验收成果。组织知识库支持通过 MCP 独立发布和检索案例。

## 版本与下载

本次发布为 [AgentMesh 1.3.166](https://github.com/leafsys1/AgentMesh/releases/tag/v1.3.166)。从同一个 Release 下载 `AgentMesh-1.3.166.tar.gz` 和 `AgentMesh-1.3.166.sha256`，在下载目录执行以下命令。

```bash
sha256sum -c AgentMesh-1.3.166.sha256
mkdir AgentMesh-1.3.166
tar -xzf AgentMesh-1.3.166.tar.gz -C AgentMesh-1.3.166
cd AgentMesh-1.3.166
sha256sum -c RELEASE-MANIFEST.sha256
```

仓库源码版本见 [package.json](package.json)，已部署实例可通过 `/healthz` 核对版本。发布包包含源码与预构建网页，运行依赖需另行安装。

## 目录

- `apps/web` 是 React / TypeScript 控制台，`dist/web` 是本次上线的构建产物。
- `apps/api` 和 `apps/worker` 提供 Web、MCP 与后台任务。共享业务逻辑、数据库迁移与契约位于 `packages`。
- `integrations/session-resume` 提供客户端会话续传适配。
- `deploy` 包含环境变量模板、部署脚本和 systemd 模板。`deploy/production-systemd` 与 `deploy/releases` 仅保留历史部署参考。新部署请按环境调整 `deploy/systemd` 下的模板。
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

## Docker 镜像

公开镜像发布在 Docker Hub：`leafsys1/agentmesh:1.3.166` 与 `leafsys1/agentmesh:latest`（托管智能体默认拉取 `leafsys1/codexweb:latest`，可通过环境变量 `HUB_AGENT_IMAGE_REPO` 覆盖为私有镜像仓库）。
