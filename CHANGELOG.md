# Changelog

## 1.0.0 — 2026-12-23（改名版：dsh-consultant → dsh-advisor-orchestrator）

改名：

- npm 包名 / Cordis 插件 `name` / bundle row 名：`dsh-consultant` → `dsh-advisor-orchestrator`
  （短称 `dsh-advisor`）；Web 客户端 ModuleLoader 入口 `id` 同步为新包名。
- 中文名：顾问编排器 / 主脑模式；UI 入口名保持「顾问思考模式」。
- 宿主规范目录：`/root/workspace/dsh-advisor-orchestrator/`；发布目录：
  `/root/workspace/dsh-advisor-orchestrator-release/`。
- HTTP 路由前缀 `/dsh-consultant/*` 与内部 section 名（`dsh-consultant:root-system` 等）保持不变，
  以兼容手机端 `local-consultant`、`local-notebook` 原生插件（名称不变）与已有前端数据。
- 安装脚本 `scripts/install.mjs` 现在会在 `dsh plugin add` 之前自动清理 profile 中的旧包名
  依赖与旧 bundle 名，并写入新 bundle。

文档与发布：

- 新增 `docs/功能介绍.md`、`docs/安装说明.md`；更新 `docs/FILES.md` 与 `docs/ARCHITECTURE.md`。
- 发布 `dsh-advisor-orchestrator-1.0.0-install.zip`（代码 + 文档 + 安装脚本，不含测试）与
  `dsh-advisor-orchestrator-1.0.0-source.zip`（完整发布目录，含测试与架构文档）。
- 修正旧文档中已移除的 `agent/turn-stopping` 等待/steer 描述：当前实现为异步后台派发，
  引擎原生完成通知唤回主 AI。

功能（本版本包含）：

- 主 AI 顾问只读边界 + 联网只读 + 子 Agent 管理；写/改/执行工具掩码 + guard 双重拦截。
- TASK_PLAN 强制拆解、子任务 ID 校验、防连续无效重试（10 分钟记忆）、动态 TASK_PLAN 注入。
- 异步后台派发与结果压缩回流（800 字符行为摘要）；并发上限 10。
- Agent Pool 持久复用（`agent-registry.json`，idle/busy/stopped，`target_agent_id` / 自动匹配 /
  `create_new` / `terminate_agent`）。
- 主/子 Agent 思考强度独立控制；顾问思考模式开关与执行授权门禁。
- 后台静默记事本（隐藏 LLM 调用、分类页自动归类）；StPageFlip 翻页记事本（手机）。
- 等价的 context-mode 能力：按根会话独立 SQLite/FTS5 归档与按需回查。
- 收尾检查 `consultant_wrapup`（inspect/delete、token 确认、archiveSession 归档、幂等）。
- 插件生命周期清理（section、掩码、工具覆盖、路由、guard、监听、定时器、在途 LLM）。

## 1.0.0 — 2026-12-22（原 dsh-consultant 首个公开版）

- 主 AI/子 Agent 工具边界与执行门禁。
- 主/子 Agent 思考强度独立保存。
- 子 Agent 上下文 SQLite/FTS5 归档与按需回查。
- V2 系统提示词（`[DSH_CONSULTANT_PROTOCOL_V2]`）。
- 分类记事本（小说/现实项目/通用）+ 自动摘要归类。
- 分页数据路由、子 Agent 对话记录路由。
- Web 端思考强度 chip、顾问模式、分页记事本、子 Agent 对话。
- 手机 dsh-go native 插件：`local-consultant`（顶栏顾问入口 + 面板）、
  `local-notebook`（顶栏记事本入口 + 离线 canvas 翻页记事本 + 回退面板）。
