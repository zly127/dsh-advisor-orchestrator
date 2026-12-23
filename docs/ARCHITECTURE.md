# 架构与数据流（1.0.0 改名版）

## 组件

```
┌──────────────────────── DSH 引擎（Node, 127.0.0.1:3080）────────────────────────┐
│                                                                                  │
│  dsh-advisor-orchestrator（宿主 Cordis 插件，lib/index.js）                        │
│    ├─ 工具守卫 + restrict 掩码（主 AI 白名单 / 子 Agent deny）                     │
│    ├─ 根系统提示词覆盖 + 动态 TASK_PLAN 块 + child-role / notebook / handoff 段    │
│    ├─ TASK_PLAN 捕获校验 + 防重复无效派发记忆（10 分钟 TTL）                       │
│    ├─ 子 Agent 覆盖工具：subagent / list_agents / terminate_agent                  │
│    ├─ Agent Pool：agent-registry.json（idle/busy/stopped，复用/新建）             │
│    ├─ 思考强度 / 授权门禁（state.json，显式 agent.model.select）                   │
│    ├─ 记事本：notebook.md（全文覆盖）+ notebook.json（分类页 + 自动摘要条目）      │
│    ├─ 后台静默记事本检查：隐藏 ctx.llm.stream（turn/end 后 debounce）             │
│    ├─ 收尾检查 consultant_wrapup（inspect/delete、token、archiveSession）          │
│    ├─ 上下文归档：per-root SQLite/FTS5（context/<root>/index.db）                  │
│    ├─ 生命周期 cleanup（section/掩码/覆盖/路由/guard/监听/定时器/AbortController） │
│    └─ HTTP 路由 /dsh-consultant/*（同源检查；本地 127.0.0.1）                      │
│                                                                                  │
│  dsh-go-bridge（/dsh-go/v1）：把 native 插件清单/面板/画布数据推给手机 App          │
│    ├─ local-consultant（native 插件，lib/index.js）                               │
│    │     └─ ctx.dshGo.panel('consultant') ──fetch──► /dsh-consultant/state|notebook|... │
│    └─ local-notebook（native 插件，lib/index.js）                                  │
│          ├─ ctx.dshGo.panel('notebook')（fallback）                                │
│          └─ ctx.dshGo.canvas('notebook-pages')（HTML/JS 离线画布）                 │
│                └─ fetch /dsh-consultant/notebook/pages                             │
└──────────────────────────────────────────────────────────────────────────────────┘
        ▲ Web/桌面端（DSH Web Client）                      ▲ 手机 dsh-go App（原生 UI + 画布 WebView）
        │ lib/client.js 通过 slots 注入 UI                    │ 顶栏 chat.header.actions（圆形图标按钮）
        │ 直接 fetch /dsh-consultant/*                       │ 面板/画布通过桥获取数据、调用 actions
```

命名约定（重要）：

- 包名 / 插件名 / bundle row 名：`dsh-advisor-orchestrator`（`lib/index.js` 的
  `export const name` 与 `lib/client.js` 的 ModuleLoader `id` / plugin `name` 同步）。
- HTTP 路由前缀：仍为 `/dsh-consultant`（`ROUTE_PREFIX`），两个 native 插件与已有前端都依赖它。
- 内部 section/effect 标签：仍以 `dsh-consultant:` 开头（如 `dsh-consultant:root-system`、
  `dsh-consultant:notebook`、`dsh-consultant:child-role`），与路由一起保持历史拼写。

## 事件与工具流

### 1. 系统提示词组装

1. 注册 `complete: true` 的 `dsh-consultant:root-system`（仅 root），另注册
   `dsh-consultant:notebook`、`dsh-consultant:handoff`、`dsh-consultant:child-role`。
2. 在 `system-prompt/assemble` 把 root sections 收敛为顾问协议文本，不再保留引擎默认编码 Agent 指令；
   子 Agent 提示词不变。
3. 每次 assemble 都动态追加
   `[[DSH_ACTIVE_TASK_PLAN_BEGIN]] … [[DSH_ACTIVE_TASK_PLAN_END]]`：当前 goal 与可用子任务 ID/摘要。
4. 文本同步写入 `$DSH_HOME/consultant/prompt.md`；包内 `prompt.md` 留档。

### 2. 工具边界与授权门禁

- `toolsService.guard(exec => guardTool(...))` + 按 Agent 的 `tools.restrict(...)` 掩码。
- 主 AI 白名单：`read`/`glob`/`grep`、`web_search`/`web_fetch`、`subagent`/`send_message`/
  `list_agents`/`terminate_agent`/`consultant_subagent_info`、`consultant_notebook_read`/
  `consultant_notebook_write`、`consultant_context_search`/`fetch`/`summary`、`consultant_wrapup`、
  `ask_user_question`/`present`。`subagent_fork` 对主 AI 隐藏并拒绝。
- 未授权（`authorized !== true`）时，`DELEGATION_TOOLS`（派发类）被 guard 拒绝；用户明确说
  “开始执行/确认执行”或点击「确认执行方案」→ `POST /authorize` → `authorized = true`。
- 子 Agent：`CHILD_DENY` 禁止再派子 Agent、禁止面向用户/部分工具；并发上限由 bundle patch
  提到 10（`maxActiveSubagents: 10`）。

### 3. TASK_PLAN 捕获与校验

1. 根 assistant 文本出现 `<<<TASK_PLAN … TASK_PLAN>>>`（标记各占单独一行）时解析 JSON，
   保存 `goal` 与 `subtasks[]`（`id`/`title`/`input`/`action`/`output`/`acceptance`/`depends_on`/
   `parallelizable`）并更新活跃计划。
2. `subagent` guard 要求：当前有合法计划；`prompt`/`description`/`name` 中的
   `子任务ID: <id>` 引用必须全部属于当前计划（无引用或含不存在 ID 即拒绝）。
3. 拒绝消息统一列出“当前可用子任务ID”与下一步；`MISSING` 额外列出本次使用的无效 ID；
   所有错误追加“新任务/新修改先输出新的完整 TASK_PLAN 追加任务、拿到新 ID 后再派发”。
4. 根会话维度记录最近一次被拒派发（kind、无效 ID、name/description、详情，10 分钟 TTL）；
   再犯返回结构化 `[REPEATED_SUBTASK_ID]`，仍被 guard 阻止；捕获新计划或成功派发后清除。

### 4. 异步派发与结果回流

1. 主 AI 在同一条 assistant 消息里可并行派发多个后台子 Agent；`subagent` 覆盖保留引擎 schema，
   新增 `target_agent_id`（只复用）/`create_new`（新建）。
2. 宿主**不**注册 `agent/turn-stopping`，不等待、不轮询、不 steer；主 AI 派发后立即继续本轮，
   没有独立工作时可以结束本轮。
3. 子 Agent 完成由引擎原生通知唤回主 AI；`subagent/start` / `subagent/end` 事件维护
   `subagent-registry.json` 与 Agent Pool；结果在回主上下文前压缩为行为摘要
   （`summarizeChild`，截断 800 字符）。
4. `subagent/start`、`session/event` 采集子 Agent 工具日志并归档到 SQLite/FTS5。

### 5. Agent Pool

- `$DSH_HOME/consultant/agent-registry.json`，每条含 `root_id`，按根会话隔离。
- 首次创建时从 `subagent-registry.json` 的 `children` 迁移种子；之后不自动重新种子。
- 选择顺序：显式 `target_agent_id`（只复用）→ 自动匹配 idle 且能力交集/role 相同（能力交集数优先、
  最近更新优先；推断不出能力时取最近更新的 idle）→ 无匹配才调用捕获的引擎原始 `subagent.execute`
  新建（保留后台派发、完成通知与并发上限）。
- 复用走 `ctx.subagents.sendMessage`，不占新增并发名额。
- `terminate_agent({agent_id})` 仅显式把条目标 `stopped` 并保留记录；普通
  `subagent/end`（完成/失败/中止）只改回 `idle` 并写 `last_summary`。

### 6. 思考强度

1. Web UI / 手机面板调用 `POST /settings`。
2. 宿主更新 `state.json`，并对当前根 Agent 显式调用
   `agent.model.select({ provider, model, reasoningEffort })`，按模型 `reasoning.efforts` 映射回退；
   子 Agent 在创建/恢复时显式应用 `subEffort`。
3. 档位：`off` 不思考 / `minimal` 极低 / `low` 低 / `medium` 中 / `high` 高 / `xhigh` 很强 /
   `max` 强思考；默认主/子均为 `high`。
4. `GET /state?sessionId=` 返回 `isChild/consultantMode/authorized/mainEffort/subEffort/effortOptions/
   notebookKind/...`，并附加 `rootTools`（当前 live root 实际可见工具名）。

### 7. 记事本与后台静默检查

- `notebook.md`：完整全文；`GET /notebook` 返回，`POST /notebook` 整份覆盖。
- 每个主 AI 可见回复结束、root `turn/end` 后，debounce（默认 1500ms）发起一次独立的隐藏
  `ctx.llm.stream`（`purpose: consultant-notebook-check`，超时 90s）。输出只能是
  `NO_UPDATE` 或 `<<<CONSULTANT_NOTEBOOK … CONSULTANT_NOTEBOOK>>>`；非法输出、失败、无更新静默丢弃。
  只写 `notebook.md`/`notebook.json`，不产生前台消息、不 append session、不 followup/steer。
- `notebook.json` 结构：`version: 1`、`kind`（`novel|project|general`）、分类页内容、自动归类
  摘要条目与去重哈希（完整覆盖时保留历史条目）。
- 新会话/恢复会话创建时静态注入一次完整记事本快照；之后主 AI 用 `consultant_notebook_read` 按需读取。
- `GET /dsh-consultant/notebook/pages` 提供分页数据；手机 `local-notebook` 的 StPageFlip 画布读取它。

### 8. 收尾检查（consultant_wrapup）

1. 根提示词要求总对话/大任务完成、准备结束回复时先调用 `consultant_wrapup({action:"inspect"})`：
   先访问记事本 → 再检查当前子代理，并按固定 6 行【收尾检查】格式输出。
2. `inspect` 返回：记事本访问结果、每个子 Agent 的名称/ID/用途/状态/最后使用时间/是否被引用/
   是否完成/是否可删除及理由、候选与保留集合、一次性确认 token、询问语、默认模型建议；
   无子代理时返回“当前无子代理，无需删除”。
3. `delete` 要求 `confirmed:true`、token 匹配且 ids 是候选子集；只删除候选；运行中/未完成/被引用/
   状态不明的一律失败并说明。删除优先 `workspaceRegistry.archiveSession(id,{stopActivity:true})`
   归档并从插件 `subagent-registry.json` 移除；重复删除幂等返回 `alreadyDeleted`。

### 9. context-mode 等价归档

- 每个根会话一个目录 `$DSH_HOME/consultant/context/<root-key>/index.db`（Node 内置 `node:sqlite` + FTS5），
  不同对话/任务不混用索引；工具日志正文截断上限 `MAX_FTS_TEXT = 20000`。
- 子 Agent 完成时生成行为摘要；主 AI 通过 `consultant_context_search` / `consultant_context_fetch` /
  `consultant_context_summary` 按需检索/回查/看摘要。
- 这是 `mksglu/context-mode` 能力的等价实现，不复制其代码、不作为其 hook+MCP 插件运行。

### 10. 生命周期

- 插件不改引擎源码；所有副作用归插件自身，cleanup 时释放：section disposer、工具掩码 disposer、
  覆盖工具 disposer、HTTP 路由、工具 guard、`ctx.on` 监听、后台检查 timer / 在途 LLM 的 AbortController、
  对 `sessionController.prompt`/`subagents.prompt` 的包装恢复。
- 热重载时新实例先释放旧实例的覆盖/掩码再注册，避免叠加。
- 数据文件保留在磁盘；插件关闭后不再注入提示词、不再拦截工具、不再写记事本。

## HTTP 路由（前缀 `/dsh-consultant`，本地 webServer）

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/state?sessionId=` | 会话状态、思考强度、授权、rootTools 等 |
| POST | `/settings` | 修改顾问模式/思考强度/记事本开关 |
| POST | `/authorize` | 确认/撤销执行授权 |
| GET | `/notebook` | 读取完整记事本与分类页 |
| POST | `/notebook` | 整文件覆盖保存记事本 |
| GET | `/notebook/pages` | 分页记事本数据（手机翻页画布） |
| GET | `/subagents` | 子 Agent 列表/状态 |
| GET | `/transcript` | 子 Agent 对话记录 |
| GET | `/context/search` | context-mode 归档检索 |

## 平台关系

- Web/桌面端：`lib/client.js` 通过 `conversation.input.right` / `conversation.input.left` slots 注入 UI。
- 手机端：`local-consultant` 提供顶栏「顾问」入口与面板；`local-notebook` 提供顶栏「记事本」入口、
  离线 StPageFlip 画布与回退面板。二者通过宿主路由与服务端 fetch 读取数据，名称不变。
- dsh-go App 的引擎重启后，新插件包与配置才会完整加载。
