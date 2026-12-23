# dsh-advisor-orchestrator（顾问编排器 / 主脑模式）

面向 DSH（DeepSeek Harness）0.3.x 的注入式 Cordis 插件：让主 AI 当**只读顾问与编排者**，
子 Agent 当**干活 AI**，并补齐任务拆解、异步派发、Agent 复用、授权门禁、记事本与上下文归档。

| 名称 | 值 |
|---|---|
| 英文包名 | `dsh-advisor-orchestrator`（短称 `dsh-advisor`） |
| 中文名 | 顾问编排器 / 主脑模式 |
| UI 入口名 | 顾问思考模式（Web 输入区左侧开关；手机顶栏入口「顾问」） |

> 包名、Cordis 插件 `name`、bundle row 名均为 `dsh-advisor-orchestrator`；
> HTTP 路由前缀 `/dsh-consultant/*` 与内部 section 名保持历史拼写，以兼容手机端
> `local-consultant`、`local-notebook` 原生插件与已有前端。详见
> [docs/功能介绍.md](docs/功能介绍.md)。

## 功能

- **主 AI 顾问边界**：只读查看（`read`/`glob`/`grep`）、联网只读（`web_search`/`web_fetch`）、
  子 Agent 管理（`subagent`/`send_message`/`list_agents`/`terminate_agent`/`consultant_subagent_info`）、
  记事本、压缩日志检索、收尾检查、用户输出；写/改/执行工具被掩码 + guard 双重拦截。
- **TASK_PLAN 强制拆解**：`<<<TASK_PLAN … TASK_PLAN>>>` 计划块；派发必须引用计划内
  `子任务ID: <id>`；拒绝记忆 10 分钟，防连续原样重试；当前计划动态注入根系统提示词。
- **异步后台派发**：不等待、不轮询、不 steer；子 Agent 完成由引擎原生通知唤回主 AI，
  结果压缩（800 字符行为摘要）回流；并发上限由 bundle patch 提到 10。
- **Agent Pool 持久复用**：`$DSH_HOME/consultant/agent-registry.json` 记录
  `idle`/`busy`/`stopped`，支持 `target_agent_id` 复用、自动匹配空闲 Agent、`create_new` 新建、
  `terminate_agent` 停止；复用不占新增并发名额。
- **思考强度独立控制**：主 AI / 子 Agent 独立档位（`off`…`max`，默认均为 `high`），
  按模型实际支持的档位回退；Web 输入区 chip 与手机顾问面板均可调整。
- **顾问思考模式与授权门禁**：默认开启；只有用户明确说“开始执行/确认执行”或点击
  「确认执行方案」才允许派发子 Agent；关闭模式或“取消执行”撤销授权。
- **后台静默记事本**：主 AI 可见回复结束、root `turn/end` 后，隐藏 LLM 调用异步判断是否更新
  `notebook.md` / `notebook.json`；不产生前台消息、不 append、不唤醒；分类页（小说/现实项目/通用）
  自动归类摘要条目。
- **StPageFlip 翻页记事本（手机）**：`local-notebook` 顶栏入口 + 离线 canvas 画布
  （page-flip、marked、DOMPurify 与许可证在 `canvas/vendor/`）。
- **context-mode 等价能力**：按根会话隔离的 SQLite + FTS5 工具日志归档、行为摘要、按需检索回查
  （`consultant_context_search`/`fetch`/`summary`）。
- **收尾检查**：`consultant_wrapup({action:"inspect"|"delete"})`：先访问记事本、再检查当前子代理；
  删除需要确认 token 且只删候选，使用 `archiveSession` 归档，幂等返回。
- **生命周期清理**：section、掩码、工具覆盖、路由、guard、监听、定时器与在途 LLM 请求随插件关闭释放；
  热重载先释放上一实例再注册。

## 包结构

```
dsh-advisor-orchestrator-release/
├── README.md                      # 本文件
├── LICENSE                        # MIT
├── CHANGELOG.md                   # 版本 / 改名记录
├── docs/
│   ├── 功能介绍.md                # 功能总览（安装包必备）
│   ├── 安装说明.md                # 安装 / 升级 / 校验 / 回滚
│   ├── FILES.md                   # 逐文件说明
│   └── ARCHITECTURE.md            # 架构、事件、路由、数据流
├── dsh-advisor-orchestrator/      # 宿主 Cordis 插件（package name: dsh-advisor-orchestrator）
│   ├── package.json
│   ├── cordis.patch.yml
│   ├── lib/index.js               # 宿主半侧
│   ├── lib/client.js              # Web 端 UI
│   ├── prompt.md                  # V2 提示词留档
│   ├── README.md
│   ├── scripts/install.mjs        # 备份 + link 安装 + 写 bundle
│   ├── scripts/rollback.mjs
│   └── test/consultant.test.mjs   # node:test（57 项）
├── dsh-go-plugins/
│   ├── local-consultant/          # 手机顾问 native 插件（名称不变）
│   └── local-notebook/            # 手机记事本 native 插件（含 canvas/vendor 与许可证）
└── scripts/
    └── install-all.sh             # 一键安装三个插件
```

## 安装

```bash
# 在发布目录根执行；默认 profile 为 web
bash scripts/install-all.sh web
```

脚本会：复制两个 native 插件到 `$DSH_HOME/dsh-go/plugins/`；备份 profile 后执行
`dsh plugin --profile <profile> add link:<宿主插件目录>`；把 `dsh-advisor-orchestrator`、
`local-consultant`、`local-notebook` 加入 `dsh.profile.bundles`。

安装后**重启 DSH 引擎**（App：设置 → 引擎 → 重启引擎），并刷新网页 / 重连 App。
详细手动安装、旧包名 `dsh-consultant` 升级步骤、校验命令与回滚方法见
[docs/安装说明.md](docs/安装说明.md)。

## 使用

- 对话输入区左侧：「顾问思考模式」开关；开启后出现「记事本」与「确认执行方案」。
  输入区模型控件旁有主/子思考强度 chip（`思考 主·高 / 子·高`）。
- 主 AI 输出 TASK_PLAN 后，在同一或后续消息中用 `subagent` 派发；子 Agent 完成后原生命令唤回主 AI。
- 用户说“开始执行/确认执行”或点击「确认执行方案」后才会放行派发；未授权时调用被拒绝。
- 总对话结束时主 AI 会执行收尾检查并给出可删除的子 Agent 建议；删除需用户确认。
- 手机端：顶栏「顾问」打开顾问面板（模式、授权、思考强度、记事本、子 Agent 对话）；
  顶栏「记事本」打开翻页记事本。

## 数据目录

运行时数据全部位于 `$DSH_HOME/consultant/`（不在发布包内，升级不覆盖）：

`state.json`、`notebook.md`、`notebook.json`、`prompt.md`、`subagent-registry.json`、
`agent-registry.json`、`context/<root-key>/index.db`、`handoffs/<workspace-key>.md`、
`logs/consultant.log`。逐项说明见 [docs/FILES.md](docs/FILES.md)。

## 已知限制

- 需要 Node.js >= 24（内置 `node:sqlite`）与 DSH 0.3.x（`engines.dsh: >=0.3.0-rc.2`）。
- 路由前缀 `/dsh-consultant/*` 与内部 section 名保持旧名以兼容 native 插件与旧数据；
  改路由需同步修改 `local-consultant`、`local-notebook` 与前端。
- 引擎内 `run_code`（PTC）可能不受 `tools.restrict` 掩码控制，由 guard 按白名单拒绝。
- 引擎强制重启时若有子 Agent 正在运行，Agent Pool 条目可能停在 `busy`：等一次正常 `subagent/end`，
  或 `terminate_agent` 后 `create_new=true` 新建。
- 旧版本已生效的白名单掩码受交集限制，可能需要新建对话或重启引擎才能完整获得新白名单。
- 后台记事本检查/收尾检查依赖模型输出格式，非法输出会静默丢弃或如实记录失败。
- `mksglu/context-mode` 为其他 Agent 框架设计，本插件实现等价能力，不复制其代码。

## License

MIT，见 [LICENSE](LICENSE)。
