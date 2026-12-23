# 文件清单（每个文件是干什么的 / 是否必需 / 装到哪里）

> 本发布目录只包含源码与文档，**不包含** `node_modules`、`state.json`、`notebook.json`、
> `credentials`、日志、会话数据或引擎副本。宿主包名为 `dsh-advisor-orchestrator`（中文名
> 顾问编排器 / 主脑模式，UI 入口名「顾问思考模式」）；HTTP 路由前缀仍为 `/dsh-consultant`。

## 根目录

| 路径 | 作用 | 是否必需 | 安装/使用位置 |
|---|---|---|---|
| `README.md` | 项目介绍、名称三行、功能、结构、安装、使用、限制 | 是（文档） | 仓库根 |
| `LICENSE` | MIT 许可证 | 是 | 仓库根 |
| `CHANGELOG.md` | 版本与改名记录 | 否 | 仓库根 |
| `scripts/install-all.sh` | 一键安装宿主 + 两个 native 插件，并补 profile bundles | 否（推荐） | 在仓库根执行 |
| `docs/功能介绍.md` | 功能总览、各模块作用、安装使用简述、已知限制 | 是（文档） | 仓库 |
| `docs/安装说明.md` | 脚本/手动安装、旧包名升级、校验、重启、回滚 | 是（文档） | 仓库 |
| `docs/FILES.md` | 本文件：逐文件说明 | 否 | 仓库 |
| `docs/ARCHITECTURE.md` | 架构、路由、数据流、事件与生命周期 | 否（开发文档） | 仓库 |

## `dsh-advisor-orchestrator/`（宿主 Cordis 插件，装进 DSH profile）

| 路径 | 作用 | 是否必需 | 装到哪里 |
|---|---|---|---|
| `dsh-advisor-orchestrator/package.json` | npm/Cordis 清单：`name: dsh-advisor-orchestrator`、`main: lib/index.js`、`exports`、`dsh.bundle.patch`、`dsh.client`（Web 客户端注入） | 是 | 插件目录（DSH profile 的 `dependencies` 以 `link:` 指向它） |
| `dsh-advisor-orchestrator/cordis.patch.yml` | profile 补丁层：把子 Agent 并发上限提到 10；插入 `id/name: dsh-advisor-orchestrator` 的插件行（`inject: [webServer]` 与默认配置：`consultantModeDefault: true`、主/子默认 `high`、`notebookAutoCheck: true`） | 是 | 通过 `dsh plugin … add` 或 `dsh.bundle.patch` 生效 |
| `dsh-advisor-orchestrator/lib/index.js` | 宿主半侧：`export const name = 'dsh-advisor-orchestrator'`；工具白名单/守卫与 restrict 掩码、TASK_PLAN 捕获校验、Agent Pool（agent-registry）、异步派发、思考强度、授权门禁、V2 根提示词与动态 TASK_PLAN 注入、后台静默记事本与分类页、收尾检查 `consultant_wrapup`、SQLite/FTS5 归档、生命周期 cleanup、HTTP 路由 `/dsh-consultant/*`（state/settings/authorize/notebook/notebook-pages/subagents/transcript/context/search） | 是 | 插件目录 `lib/` |
| `dsh-advisor-orchestrator/lib/client.js` | Web 端 UI：`window.__ModuleLoader__.load({ id: 'dsh-advisor-orchestrator' })`，输入区右侧思考强度 chip；左侧「顾问思考模式」开关、记事本分页浮层、子Agent 对话浮层、确认执行方案；数据走 `/dsh-consultant/*` | 是（Web UI） | 插件目录 `lib/`；由 `package.json` 的 `dsh.client` 注入 |
| `dsh-advisor-orchestrator/prompt.md` | V2 提示词（`[DSH_CONSULTANT_PROTOCOL_V2]`）可读副本；运行时会同步写入 `$DSH_HOME/consultant/prompt.md`，包内文件留档 | 否（参考/校验） | 仓库 / 运行时数据目录 |
| `dsh-advisor-orchestrator/test/consultant.test.mjs` | `node:test` 测试：提示词、工具掩码、门禁、思考强度、记事本、分类摘要、分页路由、subagents/transcript、Agent Pool、TASK_PLAN、收尾检查等（57 项） | 否（开发） | 仓库 |
| `dsh-advisor-orchestrator/scripts/install.mjs` | 备份 profile 文件 → `dsh plugin add link:<插件目录>` → 把 `dsh-advisor-orchestrator` 加入 `dsh.profile.bundles` | 否（安装脚本） | 仓库；`node …` 执行 |
| `dsh-advisor-orchestrator/scripts/rollback.mjs` | 用备份恢复 profile 的 `package.json` / lock / patch / cordis.yml | 否（回滚） | 仓库 |
| `dsh-advisor-orchestrator/README.md` | 宿主插件详细说明（与根 README 部分重复） | 否 | 仓库 |

### 宿主插件运行时生成的数据（不在仓库里）

位于 `$DSH_HOME/consultant/`：

| 文件 | 作用 |
|---|---|
| `state.json` | 会话级顾问模式（`consultantMode`）、授权、主/子思考强度、记事本开关；收尾检查待确认 token/候选/已删除账本（`wrapup`）；`notebookAutoCheck` 兼容保留 |
| `notebook.md` | 项目完整记事本（主 AI 整份覆盖） |
| `notebook.json` | 分类记事本：kind（小说/现实项目/通用）+ 分类页 + 自动归类摘要条目 + 去重哈希 |
| `prompt.md` | 当前注入的 V2 全量提示词 |
| `subagent-registry.json` | 子 Agent 会话、父子/根关系、显示名、运行状态 |
| `agent-registry.json` | Agent Pool：可复用子 Agent 的 `agent_id`/`name`/`role`/`capabilities`/`status`/`session_id`/`context_ref`/`last_subtask_id`/`last_summary`/时间戳（原子写，与 subagent-registry 分开） |
| `context/<root-key>/index.db` | 每根会话独立的 SQLite 归档 + FTS5 索引 |
| `handoffs/<workspace-key>.md` | 里程碑启动包（记事本快照 + 用户意图 + 摘要索引） |
| `logs/consultant.log` | 插件运行日志 |

## `dsh-go-plugins/local-consultant/`（手机顾问 native 插件）

| 路径 | 作用 | 是否必需 | 装到哪里 |
|---|---|---|---|
| `dsh-go-plugins/local-consultant/package.json` | dsh-go 清单（`dshGo.v=1`，title 顾问，icon robot）：`chat.header.actions` → `consultant-open`（label 顾问，panel consultant）；`panels` → `consultant`（chat.panel / session.tab / features，sheet）；`settings.items` → 顾问面板入口 | 是 | `$DSH_HOME/dsh-go/plugins/local-consultant/` |
| `dsh-go-plugins/local-consultant/cordis.patch.yml` | Cordis bundle 行：`id/name: local-consultant` | 是 | 同上；安装时被 `dsh.bundle.patch` 引用 |
| `dsh-go-plugins/local-consultant/lib/index.js` | 原生插件宿主半侧：`ctx.dshGo.panel('consultant', { view, data, actions })`，读取宿主 `/dsh-consultant/state|notebook|subagents|transcript`；主/子思考强度、顾问模式/授权、记事本、子 Agent 对话；服务端 fetch + 4 秒轮询，数据按字节预算截断 | 是 | 同上 |

## `dsh-go-plugins/local-notebook/`（手机记事本 native 插件）

| 路径 | 作用 | 是否必需 | 装到哪里 |
|---|---|---|---|
| `dsh-go-plugins/local-notebook/package.json` | dsh-go 清单（`capabilities: ["canvas"]`，icon book）：`chat.header.actions` → `notebook-open`（effect `open canvas:notebook-pages`，canvas 不可用时回退 `fallbackPanel`）；`panels` → `notebook`；`canvases` → `notebook-pages`（root `canvas`，entry `index.html`） | 是 | `$DSH_HOME/dsh-go/plugins/local-notebook/` |
| `dsh-go-plugins/local-notebook/cordis.patch.yml` | Cordis bundle 行：`id/name: local-notebook` | 是 | 同上 |
| `dsh-go-plugins/local-notebook/lib/index.js` | 原生插件宿主半侧：`ctx.dshGo.panel('notebook', …)`（回退面板：上一页/下一页/刷新、页码、摘要、条目）与 `ctx.dshGo.canvas('notebook-pages', …)`（当前页数据 + prev/next/refresh 动作）；读取宿主 `/dsh-consultant/notebook/pages` | 是 | 同上 |
| `dsh-go-plugins/local-notebook/canvas/index.html` | 离线翻页画布页面：书页/纸张视觉、分类徽章、页码、摘要、逐条卡片、翻页动画、按钮；加载 vendor 资源 | 是（画布） | 同上 `canvas/` 目录 |
| `dsh-go-plugins/local-notebook/canvas/notebook.js` | 画布脚本：接收 `window.dshCanvas` 的 `init/patch/theme`，渲染当前页，按钮调用 `invoke('prev'|'next'|'refresh')`，`ready/resize` 控制高度 | 是（画布） | 同上 `canvas/` 目录 |
| `dsh-go-plugins/local-notebook/canvas/vendor/page-flip.browser.js` | StPageFlip（page-flip）浏览器构建，翻页效果 | 是（画布） | 同上 `canvas/vendor/` |
| `dsh-go-plugins/local-notebook/canvas/vendor/stPageFlip.css` | StPageFlip 样式 | 是（画布） | 同上 |
| `dsh-go-plugins/local-notebook/canvas/vendor/LICENSE-page-flip.txt` | page-flip 许可证 | 是（合规） | 同上 |
| `dsh-go-plugins/local-notebook/canvas/vendor/marked.umd.js` | marked Markdown 渲染器（UMD） | 是（画布） | 同上 |
| `dsh-go-plugins/local-notebook/canvas/vendor/LICENSE-marked.txt` | marked 许可证 | 是（合规） | 同上 |
| `dsh-go-plugins/local-notebook/canvas/vendor/purify.min.js` | DOMPurify，清理渲染后的 HTML | 是（画布） | 同上 |
| `dsh-go-plugins/local-notebook/canvas/vendor/LICENSE-dompurify-Apache-2.0.txt` | DOMPurify 的 Apache-2.0 许可证 | 是（合规） | 同上 |
| `dsh-go-plugins/local-notebook/canvas/vendor/LICENSE-dompurify-MPL-2.0.txt` | DOMPurify 的 MPL-2.0 许可证 | 是（合规） | 同上 |
| `dsh-go-plugins/local-notebook/canvas/vendor/README.md` | vendor 来源与版本说明 | 否 | 同上 |

## 不需要 / 不要提交的内容

- `node_modules/`、`pnpm-lock.yaml`（按环境重新 `dsh plugin add` 生成）
- `state.json`、`notebook.json`、`notebook.md`、`subagent-registry.json`、`agent-registry.json`、`context/`、`logs/`、`handoffs/`
- `$DSH_HOME/sessions/`、`$DSH_HOME/.credentials.yaml`、任何 token/secret/password
- DSH 引擎副本、App 源码、运行时副本

## 安装位置速查

| 源码目录 | 目标位置 | 启用方式 |
|---|---|---|
| `dsh-advisor-orchestrator/` | 任意固定目录（如 `~/.dsh/plugins/dsh-advisor-orchestrator` 或仓库内） | `node dsh-advisor-orchestrator/scripts/install.mjs --home ~/.dsh --profile web`（在 profile `dependencies` 写 `link:`，并把 `dsh-advisor-orchestrator` 加进 bundles） |
| `dsh-go-plugins/local-consultant/` | `$DSH_HOME/dsh-go/plugins/local-consultant/` | `DSH_HOME=~/.dsh dsh plugin --profile web add <路径>` + 加入 bundles |
| `dsh-go-plugins/local-notebook/` | `$DSH_HOME/dsh-go/plugins/local-notebook/` | 同上 |
