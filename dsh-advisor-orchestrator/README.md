# dsh-advisor-orchestrator（顾问编排器 / 主脑模式）— 宿主插件

面向 DSH（DeepSeek Harness）0.3.x 的注入式 Cordis 插件。英文包名 `dsh-advisor-orchestrator`
（短称 `dsh-advisor`），中文名「顾问编排器 / 主脑模式」，UI 入口名「顾问思考模式」。

> 本包名/插件名 `export const name`/bundle row 已从 `dsh-consultant` 改为 `dsh-advisor-orchestrator`。
> HTTP 路由前缀仍为 `/dsh-consultant`、内部 section 名仍以 `dsh-consultant:` 开头——
> 手机端 `local-consultant`、`local-notebook` 原生插件与已有 Web UI 依赖这些名字。

## 功能要点

- **主 AI 顾问边界**：只读 `read`/`glob`/`grep`、联网只读 `web_search`/`web_fetch`、子 Agent 管理
  `subagent`/`send_message`/`list_agents`/`terminate_agent`/`consultant_subagent_info`、记事本
  `consultant_notebook_read`/`consultant_notebook_write`、context 检索 `consultant_context_search`/`fetch`/`summary`、
  收尾检查 `consultant_wrapup`、用户输出 `ask_user_question`/`present`。写/改/执行工具被掩码 + guard 双重拦截。
- **TASK_PLAN**：`<<<TASK_PLAN … TASK_PLAN>>>` 计划块捕获与校验；派发须带计划内的 `子任务ID: <id>`；
  被拒派发记忆 10 分钟，防原样重试；活跃计划动态注入根系统提示词。
- **异步后台派发**：不等、不轮询、不 steer；子 Agent 完成由引擎原生通知唤回；结果压缩（800 字符）回流。
- **Agent Pool**：`agent-registry.json` 记录 idle/busy/stopped；`target_agent_id` 复用、自动匹配空闲、
  `create_new` 新建、`terminate_agent` 停止。首次从 `subagent-registry.json` 迁移种子。
- **思考强度**：主/子独立档位（off/minimal/low/medium/high/xhigh/max，默认 high），
  按模型实际 `reasoning.efforts` 回退；Web chip 与手机面板均可调整。
- **顾问思考模式与授权**：`consultantMode` 开关 + `authorized` 门禁；用户确认后（按钮或“开始执行”）
  才允许派发；关闭模式/取消执行撤销授权。
- **后台静默记事本**：主 AI 可见回复结束、root `turn/end` 后，隐藏 `ctx.llm.stream` 调用判断是否更新
  `notebook.md` / `notebook.json`（只接受 `NO_UPDATE` 或 `<<<CONSULTANT_NOTEBOOK … CONSULTANT_NOTEBOOK>>>`）；
  不改会话、不发前台消息；分类页（小说/现实项目/通用）自动归类摘要条目。
- **context-mode 等价**：按根会话隔离的 SQLite/FTS5 归档（`context/<root-key>/index.db`），工具日志、
  行为摘要、按需回查。
- **收尾检查**：`consultant_wrapup({action:"inspect"|"delete"})`；删除需确认 token 且只删候选；
  优先 `archiveSession` 归档；幂等返回。
- **生命周期清理**：section、工具掩码、覆盖工具、路由、guard、监听、定时器、在途 LLM 请求在关闭时释放；
  热重载先释放上一实例再注册。

## 安装

```bash
# 推荐：发布目录根执行一键脚本（宿主 + 两个 native 插件）
bash scripts/install-all.sh web

# 仅本宿主插件：
node scripts/install.mjs --home "$HOME/.dsh" --profile web
```

`install.mjs` 会备份 profile 的 `package.json`/`pnpm-lock.yaml`/`cordis.patch.yml`/`cordis.yml`，
把旧包名 `dsh-consultant` 的依赖与 bundle 名迁移为新包名，再执行
`dsh plugin --profile <profile> add link:<本目录>` 并把 `dsh-advisor-orchestrator` 写入 bundles。
安装后**重启 DSH 引擎**。

回滚（恢复 profile 备份）：

```bash
node scripts/rollback.mjs --home "$HOME/.dsh" --profile web \
  --backup "$HOME/.dsh/backup/dsh-advisor-orchestrator-<时间戳>"
```

## 配置（cordis.patch.yml）

- 把 `@deepseek-ai/dsh-subagent` 的 `maxActiveSubagents` 从 8 提到 10；
- 插入插件行 `id/name: dsh-advisor-orchestrator`（`inject: [webServer]`）：
  `maxActiveSubagents: 10`、`consultantModeDefault: true`、`mainEffortDefault: high`、
  `subEffortDefault: high`、`notebookAutoCheck: true`。

## 路由（前缀 `/dsh-consultant`，本地 webServer）

`GET /state?sessionId=`、`POST /settings`、`POST /authorize`、`GET|POST /notebook`、
`GET /notebook/pages`、`GET /subagents`、`GET /transcript`、`GET /context/search`。
`GET /state` 附加 `rootTools`（当前 live root 可见工具名）。

## 数据目录（`$DSH_HOME/consultant/`）

`state.json`（模式/授权/思考强度/记事本开关/收尾检查待确认）、`notebook.md`、`notebook.json`、
`prompt.md`、`subagent-registry.json`、`agent-registry.json`（Agent Pool）、
`context/<root-key>/index.db`（SQLite/FTS5）、`handoffs/<workspace-key>.md`、`logs/consultant.log`。

## 已知限制

- 需要 Node.js >= 24（`node:sqlite`）与 DSH 0.3.x。
- 路由前缀与内部 section 名保留旧拼写用于兼容 native 插件；改名需同步修改两个 native 插件。
- `run_code`（PTC）可能不被 `tools.restrict` 隐藏，由 guard 拒绝。
- 强制重启时运行中的子 Agent 条目可能停在 `busy`：等一次正常 `subagent/end` 或 `terminate_agent`
  后 `create_new=true`。
- 旧版本已生效的白名单掩码受交集限制，可能需要新建对话/重启引擎。
- 后台记事本检查、收尾检查依赖模型输出格式；非法输出静默丢弃或如实记录。
- `mksglu/context-mode` 为本插件等价实现，不是原项目代码。

## 许可证

MIT（见发布目录根 `LICENSE`）。
