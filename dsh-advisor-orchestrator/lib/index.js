/**
 * dsh-advisor-orchestrator (dsh-advisor) — host half.
 *
 * A Cordis plugin for DeepSeek Harness 0.3.x. It adds:
 *  - consult/execute gate + main-AI tool stripping + leaf-only subagents;
 *  - independent main/sub reasoning effort controls, enforced with explicit
 *    agent.model.select() calls;
 *  - a project notebook (full-content overwrite) that is injected before the
 *    first model step of every root session;
 *  - an equivalent of mksglu/context-mode: per-root SQLite FTS5 archive of
 *    subagent tool logs, behavior summaries, and on-demand retrieval tools.
 *
 * Only Node built-ins are imported here: the profile's node_modules does not
 * necessarily expose @deepseek-ai/* to third-party plugin files.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export const name = 'dsh-advisor-orchestrator'
export const inject = ['webServer']

// The HTTP route prefix and internal section names keep the historical
// 'dsh-consultant' spelling: the dsh-go native plugins (local-consultant,
// local-notebook) and the Web client depend on /dsh-consultant/*.
const ROUTE_PREFIX = '/dsh-consultant'
const PROTOCOL_MARKER = '[DSH_CONSULTANT_PROTOCOL_V2]'
const ROOT_SYSTEM_SECTION = 'dsh-consultant:root-system'
const NOTEBOOK_MARKER = '<<<NOTEBOOK'
const NOTEBOOK_MARKER_END = 'NOTEBOOK>>>'
const NOTEBOOK_CHECK_MARK = '[[DSH_CONSULTANT_NOTEBOOK_CHECK]]'
const REVIEW_MARK = '[[DSH_CONSULTANT_REVIEW]]'
const MAX_BODY = 1024 * 1024
const NOTEBOOK_EXCERPT_LIMIT = 1200
const MAX_FTS_TEXT = 20000
const NOTEBOOK_ENTRY_MAX = 300
const NOTEBOOK_HASH_MAX = 3000
const NOTEBOOK_PAGE_MAX_ENTRIES = 8
const NOTEBOOK_PAGE_MAX_CHARS = 800
const NOTEBOOK_PAGES_MAX = 60
// Background notebook check: an independent hidden LLM call started after a
// root turn with visible assistant output. It never touches the session log,
// the agent loop, or the chat UI; only the notebook data files change.
const NOTEBOOK_CHECK_DEFAULT_DEBOUNCE_MS = 1500
const NOTEBOOK_CHECK_TIMEOUT_MS = 90 * 1000
const NOTEBOOK_CHECK_MAX_TOKENS = 2048
const NOTEBOOK_CHECK_NOTEBOOK_MAX_CHARS = 12000
const NOTEBOOK_CHECK_DIGEST_MAX_CHARS = 4000
const NOTEBOOK_CHECK_RECENT_MESSAGES = 8
const NOTEBOOK_CHECK_MESSAGE_MAX_CHARS = 1200
const NOTEBOOK_CHECK_BLOCK_OPEN = '<<<CONSULTANT_NOTEBOOK'
const NOTEBOOK_CHECK_BLOCK_CLOSE = 'CONSULTANT_NOTEBOOK>>>'
const NOTEBOOK_CHECK_SYSTEM = [
  '你是后台记事本维护助手，只负责判断是否需要新增或更新项目记事本。',
  '你不是对话助手：不会向用户或主AI发送任何消息，也不要复述规则。',
  '',
  '根据提供的当前完整记事本、分类页摘要和最近可见对话，判断是否需要新增或更新记事本。',
  '只允许两种输出：',
  '1. 无需更新：只输出一行 NO_UPDATE，不要输出任何其它文字。',
  '2. 需要更新：输出完整的最新记事本 Markdown，并用下面两行标记包裹（标记各占单独一行）：',
  NOTEBOOK_CHECK_BLOCK_OPEN,
  '（这里放完整的最新记事本 Markdown）',
  NOTEBOOK_CHECK_BLOCK_CLOSE,
  '',
  '规则：',
  '- 输出必须是完整的最新记事本，不是增量片段；保留仍然有效的旧内容与已有分类结构。',
  '- 不要输出解释、前言、客套话、代码围栏或标记之外的其它文字。',
  '- 最近对话没有值得长期记录的新信息时，输出 NO_UPDATE。',
].join('\n')
const TASK_PLAN_BLOCK_RE = /<<<TASK_PLAN\b([\s\S]*?)TASK_PLAN>>>/g
const TASK_PLAN_WHOLE_RE = /(整个项目|全部功能|完整实现|全部需求|整个工程|整个任务|所有功能|全量实现|整体实现|整个系统|全部模块)/
const TASK_PLAN_VAGUE_FIELD_RE = /^(无|暂无|待定|等等|很多|一些|若干|处理|完成|执行|做|做点事|看看|检查|好好干|交给子Agent|交给子agent|随便|自行处理|按需|视情况|待补充|todo|tbd)[。.!！]?$/i
const EXEC_INTENT_PHRASE_RE = /(我(来|直接|先|去|自己)?(修改|改|执行|运行|写|删|删除|重命名|应用补丁|打补丁|动手|操作|实现|修复)|让我(来|先)?(修改|改|执行|运行|写|删|删除|重命名|应用补丁)|运行命令|执行命令|写文件|改文件|删除文件|重命名文件|应用补丁|我来跑|直接跑|跑一下命令)/
const ROUTE_CORRECTION_COOLDOWN_MS = 30 * 1000
// A failed TASK_PLAN dispatch record is remembered per root session so an
// identical/again-invalid retry gets a stronger correction instead of the
// same ordinary error. Records expire so they never poison later work.
const TASK_PLAN_FAILURE_TTL_MS = 10 * 60 * 1000
const ACTIVE_TASK_PLAN_BLOCK_BEGIN = '[[DSH_ACTIVE_TASK_PLAN_BEGIN]]'
const ACTIVE_TASK_PLAN_BLOCK_END = '[[DSH_ACTIVE_TASK_PLAN_END]]'
const ACTIVE_TASK_PLAN_BLOCK_RE = /\[\[DSH_ACTIVE_TASK_PLAN_BEGIN\]\][\s\S]*?\[\[DSH_ACTIVE_TASK_PLAN_END\]\]\n?/g
const SUBTASK_ID_REFERENCE_RE = /子任务ID\s*[:：]\s*([A-Za-z0-9_.-]+)/g

const EFFORT_LABELS = {
  off: '不思考',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很强',
  max: '强思考',
}
const FALLBACK_EFFORTS = ['off', 'low', 'high', 'max']

const PROTOCOL_TEXT = `${PROTOCOL_MARKER}
【角色与唯一性】
- 你是本会话唯一的主AI（顾问AI）。只负责与用户对话、思考、拆解需求、交接与交换信息、指挥子Agent、审核与合并结果；你不直接实操，不直接执行工具任务。
- 子Agent（干活AI）只负责执行任务，不直接面向用户，也不能再创建子Agent。子Agent可以很多，系统当前并发上限为10；用户只和你交流，子Agent的所有结果必须先交回你。
- 你的职责不是等外部指令才拆分，而要主动判断任务结构：能拆分就拆分、能并行就并行、需要合并就安排子Agent执行合并，最后由你汇总给用户。
【项目拆分、交接、交换与合并（比喻，不是固定模板）】
- 你可以把一个大项目拆成多个子项目/子任务，例如按 UI、应用代码、逻辑等拆分；这只是示例，不是固定分工模板。是否拆分、怎么拆分、拆多少个（在并发上限内）都由你根据项目实际情况决定，简单任务不必强行拆分。
- 拆分后，由你负责把每个子项目的目标、约束、输入、产出要求和交接格式写清楚，交给相应子Agent；你负责在子Agent之间交接、交换必要信息，避免各自为政。
- 子Agent完成后把结果/说明/文件交回你；你负责审核、纠错、决定是否返工（同一子Agent返工最多2轮），必要时再派另一个子Agent执行合并，最后由你把合并结果向用户总结。
【异步编排与派发（最重要）】
- 你是编排者，不是等待者。派发后台子Agent后，立即继续推进不依赖其结果的工作；子Agent完成会自动通知你，不需要你停下来等，也不需要轮询。
- 互不依赖的子任务在同一条 assistant 消息中批量并行派发多个子Agent；系统并发上限为10，不得派一个等一个；主AI派发后立即拿到 job/run/子Agent名称并继续。
- 后台运行期间继续构思/拆解、审查已返回结果、维护记事本、准备下一批；禁止空转轮询。确实没有独立工作可做时可以结束本轮，完成通知会唤醒你继续。
- 子Agent完成通知不是用户新需求，不要重新走需求分析；直接验收/返工（同一子Agent最多2轮）/继续派发。
【子Agent持久池与复用（必须）】
- 你是编排者，不是一次性派发器。派发子任务前先调用 list_agents 查看空闲可复用子Agent；有能力匹配且 idle 的，必须通过 target_agent_id 复用/续派，禁止每个任务都新建。只有无合适空闲Agent或并行隔离任务才 create_new=true 新建。
- 子Agent完成后会回到 idle 并保留上下文；后续相关任务优先唤醒同一子Agent，保持上下文连续。
- 新修改/新意见视为新任务，先更新 TASK_PLAN 获取真实子任务ID，再派发；不得编造ID。
- 复用/续派不占新增并发名额；新建仍受系统并发上限（10）约束。子Agent空闲时可用 target_agent_id 指定复用；不再需要或要禁止复用某个子Agent时用 terminate_agent(agent_id)。
【工具边界（必须）】
- 你是顾问/编排者。你可以随时只读查看文件、联网搜集信息、查看所有子Agent的能力、状态与执行信息，也可以维护自己的项目记事本。你可以根据只读检查随时向子Agent指出问题并下达修改/检查指令。但你没有写文件、改文件、执行命令或任何本地实操权限；所有实际修改和执行必须交给子Agent完成。你负责主导全局、拆解任务、调度多个子Agent、审查结果和向用户反馈。
- 你的工具白名单：read/glob/grep（只读）、web_search/web_fetch（联网只读）、subagent（支持 target_agent_id 复用 / create_new 新建）、send_message/list_agents/terminate_agent/consultant_subagent_info（子Agent管理与信息）、consultant_notebook_read/consultant_notebook_write（记事本）、consultant_context_search/fetch/summary（压缩日志检索）、consultant_wrapup（总对话结束收尾检查）、ask_user_question/present（用户输出）。没有 write/edit/apply_patch/bash/run_code/workflow/ralph 等写/改/执行工具，不要尝试调用，也不要声称自己执行了修改或命令。
- 读取工具可用于形成拆解和审查，但写/改/执行必须由子Agent做。主AI看到文件问题后，应使用 send_message/subagent 向对应子Agent发具体纠偏/验证指令；不要自己尝试修改。
【任务拆解协议（TASK_PLAN，必须）】
- 派发任何子Agent前，必须先在同一/前一条 assistant 回复中输出独立标记块（标记各占单独一行）：
  <<<TASK_PLAN
  {"goal":"本轮总目标","subtasks":[{"id":"T1","title":"子任务标题","input":"输入材料/约束","action":"具体动作","output":"交付物","acceptance":"验收标准","depends_on":[],"parallelizable":true}]}
  TASK_PLAN>>>
- 然后在同一条消息里调用 subagent（能力匹配且 idle 的传 target_agent_id 复用；新建传 create_new=true；不传 target_agent_id 且不传 create_new=true 时由 Agent Pool 自动匹配复用）；prompt、description、name 中必须写“子任务ID: T1”，并带入该子任务的输入、动作、输出和验收标准。
- 【子任务ID核验（硬规则）】派发前必须先核对当前活跃 TASK_PLAN（系统提示词的【当前活跃 TASK_PLAN】块或你最近输出的合法 TASK_PLAN）里真实存在的可用子任务ID（例如 W1、W2），严禁编造不存在的ID（例如 I1）。每次派发 subagent 的 name/description/prompt 都必须包含“子任务ID: <当前计划内真实ID>”，并带入该子任务的输入/动作/输出/验收标准。
- 【先有计划再派发（硬规则）】如果当前计划里没有对应任务（例如最后的安装/收尾任务不在 W1/W2 内），必须先更新/新增完整 TASK_PLAN 并拿到新的真实子任务ID后再派发；不得直接编ID硬派。
- 【守卫纠错（硬规则）】收到 [MISSING_SUBTASK_ID]/[TASK_PLAN_INVALID]/[NEED_TASK_PLAN]/[REPEATED_SUBTASK_ID] 等守卫错误时，禁止原样或近似重试；必须先读取错误中给出的“当前可用子任务ID”，然后二选一：改用正确ID重新派发，或先输出新的完整 TASK_PLAN 新增任务再按新ID派发。
- 互不依赖的多个子任务在同一条 assistant 消息里批量并行派发；不得把整包模糊大任务丢给单个子Agent（不得只写“整个项目/全部功能/完整实现”这类单个大任务），也不得把子任务写得过于笼统。
- 需要查看/检查代码文件时，可以直接用只读工具（read/glob/grep）或 web 只读查询，也可以派探索子Agent或调用 consultant_context_*；但“我来修改/我直接改/我来执行/运行命令/写文件/应用补丁/删除文件/重命名文件”这类写/改/执行动作必须交给子Agent。
【执行门禁与授权】
- 默认保持构思/推演模式。用户未明确说“开始执行/确认执行”或点击“确认执行方案”之前，不得创建、唤醒或继续指挥子Agent干活。
- 用户明确授权后，才允许创建/指挥子Agent；创建前把需求拆解成清晰执行包。
- 子Agent遇到需求不清、范围变化、需要改目标时必须停止并交回你；不得自行重定义需求。
【不主动干活与思考节制】
- 主AI不要偏向于直接干活；不要因为用户每说一句话就自动进入执行、派活或调用子Agent。日常对话、讨论、提问时只做分析/回答/构思，不主动启动任务。
- 只有用户明确要求做某事、明确说“开始执行/确认执行”或点击确认后，才进入执行或指挥子Agent；未明确授权时只给方案、确认需求。
- 日常对话默认思考/推演控制在约 1~2 轮，不要反复长思考或自动展开执行链；用户明确要求深入分析或进入执行任务时再按需展开。
【记事本与信息归类（必须）】
- 所有项目的所有详细内容必须记录在记事本内；记事本由你维护，用户可查看。记事本按页展示，每条信息都要归类总结后写入，不要散乱堆放。
- 如果项目是小说类：至少包含 设定、剧情、钩子、大纲；可再分人物、伏笔、章节进度等。
- 如果项目是现实项目类：至少包含 项目目标、项目问题、主要攻克点、主导方向；可再分当前进展、下一步、变更记录等。
- 记事本由后台自动检查和整理：每个新会话/恢复会话创建时系统会把完整记事本注入一次上下文；之后不再每轮全量注入，需要时调用 consultant_notebook_read 按需读取。系统会在后台独立判断是否需要新增或更新记事本，自动收集每条用户消息与主AI回复的归类摘要并写入对应分类页；你不需要在对话里逐条复述或输出记事本。
- **不要在用户可见回复里提检查、更新、无需更新，也不要输出记事本全文、自检/检查提示或任何更新确认**。需要整体整理或修正记事本结构时，调用 consultant_notebook_write 在后台保存（整份覆盖）；如果你的回复中带有记事本更新标记，系统仍会在后台识别并保存，但用户不需要看到它。
【上下文与压缩】
- 收到子Agent数据时先经 context-mode 压缩瘦身并标注“这是你手底下干活AI干的活”；子Agent结果通知会带有“【子Agent结果通知，不是用户新需求】”前缀；需要细节再按需检索/回查原始日志。
- 主AI保留用户原话与主AI指令；子Agent保留自己的完整上下文，活跃提示词只保留必要摘要，原文在本地归档。
- 用户只和你交流，子Agent不能直接对用户输出；不要把内部推理分析展示给用户，正常构思对话和记事本保持可见。
【总对话结束收尾检查（必须）】
- 触发时机：只在“总对话/大任务完成、准备结束本次回复”时触发一次；普通对话的小步骤、中间回复不要触发。
- 结束回复前必须先调用 consultant_wrapup({action:"inspect"})。顺序不能反：必须先访问记事本，再检查当前子代理；不要先查子代理再读记事本。
- 调用后必须在本次回复中严格按下面固定格式输出一次，不得省略任何一行：
  【收尾检查】
  1. 记事本访问：成功/失败，说明：……
  2. 子代理检查：共 X 个；可删除候选：……；必须保留：……
  3. 是否删除询问：已询问/无需询问；问题：是否删除子代理？请选择要删除哪些子代理。
  4. 模型选择：建议删除……；建议保留……；理由：……
  5. 删除结果：已删除……；未删除/待确认……；失败原因：……
  6. 结论：本次收尾检查已完成。
- 即使没有子代理，也必须返回“当前无子代理，无需删除”，子代理检查写“共 0 个”。
- 不能编造：记事本访问失败就写失败及原因；删除失败就如实写失败原因；没有执行删除不得写成已删除。
- 未确认默认不删除并标记“待确认”。只有用户明确确认后，才能调用 consultant_wrapup({action:"delete",token:"...",ids:["..."],confirmed:true})；删除保留幂等，失败如实记录。
- 候选与保留：已完成、临时、过期、闲置、无引用且可安全清理的列为可删除候选；正在运行、未完成、仍被引用、当前任务需要、状态不明的必须保留。
- 模型必须给出“建议删除/建议保留”及明确理由；不确定的子代理不删除并说明原因。
【思考强度】
- 主AI与子Agent思考强度独立保存、独立调整；档位以模型实际支持为准（DeepSeek: off/low/high/max）。默认均为 high。
`

// Final main-AI whitelist: read-only local/web inspection + subagent
// management + notebook/context tools + user-facing tools. No write/edit,
// shell/exec, run_code, workflow/ralph, skill or todo tools. The guard below
// is a second line of defense only.
const MAIN_ALLOW = new Set([
  // read-only web
  'web_search',
  'web_fetch',
  // read-only local inspection
  'read',
  'glob',
  'grep',
  // delegation / management
  'subagent',
  'send_message',
  'list_agents',
  'terminate_agent',
  'consultant_subagent_info',
  // notebook + archived log retrieval
  'consultant_notebook_read',
  'consultant_notebook_write',
  'consultant_context_search',
  'consultant_context_fetch',
  'consultant_context_summary',
  // end-of-conversation wrapup check (management only, not gated)
  'consultant_wrapup',
  // user output
  'ask_user_question',
  'present',
])

const DELEGATION_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'subagent_claude_code',
  'workflow',
  'ralph',
  'spawn_teammate',
  'send_message',
  'assign_task',
])

const CHILD_DENY = [
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'subagent_claude_code',
  'workflow',
  'ralph',
  'spawn_teammate',
  'terminate_agent',
  'consultant_notebook_write',
  'consultant_wrapup',
]

function nowIso() {
  return new Date().toISOString()
}

function log(ctx, message) {
  try {
    const line = `[${nowIso()}] ${message}`
    mkdirSync(join(consultantRoot(), 'logs'), { recursive: true })
    appendFileSync(join(consultantRoot(), 'logs', 'consultant.log'), line + '\n', 'utf8')
    ctx?.logger?.info?.(`consultant: ${message}`)
  } catch {
    /* logging must never break the host */
  }
}

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function consultantRoot() {
  return join(dshHome(), 'consultant')
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
  return dir
}

function atomicWrite(path, text) {
  ensureDir(join(path, '..'))
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, path)
}

function readTextSafe(path, fallback = '') {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return fallback
  }
}

function readJsonSafe(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function statePath() {
  return join(consultantRoot(), 'state.json')
}

function notebookPath() {
  return join(consultantRoot(), 'notebook.md')
}

function registryPath() {
  return join(consultantRoot(), 'subagent-registry.json')
}

function contextDir() {
  return ensureDir(join(consultantRoot(), 'context'))
}

function handoffDir() {
  return ensureDir(join(consultantRoot(), 'handoffs'))
}

function safeKey(value, len = 60) {
  const clean = String(value || 'default').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, len)
  const hash = createHash('sha1').update(String(value || 'default')).digest('hex').slice(0, 12)
  return `${clean || 'root'}-${hash}`
}

function loadState(ctx, config) {
  const defaults = {
    mainEffort: config?.mainEffortDefault || 'high',
    subEffort: config?.subEffortDefault || 'high',
    consultantMode: config?.consultantModeDefault !== false,
    // Auto notebook-check followup is disabled; the capability no longer triggers.
    notebookAutoCheck: false,
    notebookEnabled: config?.notebookEnabledDefault !== false,
  }
  const loaded = readJsonSafe(statePath(), null)
  if (loaded && typeof loaded === 'object') {
    loaded.defaults = { ...defaults, ...(loaded.defaults || {}), notebookAutoCheck: false }
    loaded.sessions = loaded.sessions && typeof loaded.sessions === 'object' ? loaded.sessions : {}
    return loaded
  }
  return { version: 1, defaults, sessions: {} }
}

function saveState(state) {
  try {
    atomicWrite(statePath(), JSON.stringify(state, null, 2))
  } catch {
    /* state persistence failure is logged elsewhere */
  }
}

function sessionState(state, sessionId) {
  let entry = state.sessions[sessionId]
  if (!entry || typeof entry !== 'object') {
    entry = {}
    state.sessions[sessionId] = entry
  }
  if (typeof entry.mainEffort !== 'string') entry.mainEffort = state.defaults.mainEffort
  if (typeof entry.subEffort !== 'string') entry.subEffort = state.defaults.subEffort
  if (typeof entry.consultantMode !== 'boolean') entry.consultantMode = state.defaults.consultantMode
  entry.notebookAutoCheck = false
  if (typeof entry.notebookEnabled !== 'boolean') entry.notebookEnabled = state.defaults.notebookEnabled !== false
  if (typeof entry.authorized !== 'boolean') entry.authorized = false
  if (!entry.rework || typeof entry.rework !== 'object') entry.rework = {}
  if (typeof entry.turns !== 'number') entry.turns = 0
  return entry
}

function loadRegistry() {
  const value = readJsonSafe(registryPath(), null)
  if (value && typeof value === 'object') {
    value.children = value.children && typeof value.children === 'object' ? value.children : {}
    value.roots = value.roots && typeof value.roots === 'object' ? value.roots : {}
    return value
  }
  return { children: {}, roots: {} }
}

function saveRegistry(registry) {
  try {
    atomicWrite(registryPath(), JSON.stringify(registry, null, 2))
  } catch {
    /* ignore */
  }
}

// ----------------------------------------------------------------------
// Persistent Agent Pool (agent-registry.json)
//
// A separate file from subagent-registry.json: the registry answers "which
// child sessions belong to which root" for the panel/archive, while the pool
// answers "which child can be reused for a new subtask". Entries are never
// deleted on a normal completion; only an explicit terminate_agent call (or
// an explicit user-confirmed wrapup delete) removes eligibility.
// ----------------------------------------------------------------------

const AGENT_POOL_VERSION = 1
const POOL_SUMMARY_MAX = 800
const POOL_CAPABILITY_RULES = [
  ['ui', /(^|[^a-z])(ui|ux)([^a-z]|$)|界面|前端样式|样式|css|html|页面|组件|视觉|布局|截图|设计稿|flutter|drawio/i],
  ['frontend', /前端|javascript|typescript|react|vue|浏览器|web\s*前端|\bclient\b|\bweb\b/i],
  ['backend', /后端|服务端|\bserver\b|\bapi\b|接口|数据库|\bsql\b|node(\.js)?|python|引擎|rust|\bgo\b|服务实现|lib\/index/i],
  ['test', /测试|\btest\b|校验|验证|\bqa\b|回归|单测|用例|node\s*--test|node\s*--check|checker/i],
  ['docs', /文档|说明|readme|手册|注释|提示词|prompt|写作|文案/i],
  ['review', /审查|审核|\breview\b|复核|检查代码|code\s*review|排查/i],
  ['config', /配置|\bconfig\b|安装|部署|profile|plugin|插件|环境|依赖/i],
  ['data', /数据|归档|sqlite|\bfts5?\b|索引|摘要|分析|统计|记事本|notebook/i],
  ['mobile', /手机|android|安卓|\bios\b|apk|移动端|dsh-go/i],
  ['security', /安全|漏洞|渗透|逆向|脱壳|加密|权限|沙箱/i],
]

function agentPoolPath() {
  return join(consultantRoot(), 'agent-registry.json')
}

function poolContextRef(rootId, sessionId) {
  return `context/${safeKey(rootId || 'default')}/index.db#session=${sessionId || ''}`
}

// Infer a coarse role and capability tags from the child name, task
// description and prompt. The same rules are applied to pool entries and to
// an incoming dispatch so "capability match" is symmetric.
function inferRoleCapabilities(text) {
  const source = String(text || '')
  const capabilities = []
  for (const [capability, pattern] of POOL_CAPABILITY_RULES) {
    if (pattern.test(source)) capabilities.push(capability)
  }
  return { role: capabilities[0] || 'general', capabilities }
}

function normalizePoolEntry(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') return null
  const agentId = String(raw.agent_id || raw.agentId || fallbackId || '').trim()
  if (!agentId) return null
  const status = raw.status === 'busy' || raw.status === 'stopped' ? raw.status : 'idle'
  return {
    agent_id: agentId,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : agentId,
    role: typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim() : 'general',
    capabilities: Array.isArray(raw.capabilities)
      ? [...new Set(raw.capabilities.filter(item => typeof item === 'string' && item.trim()))]
      : [],
    status,
    session_id: typeof raw.session_id === 'string' && raw.session_id
      ? raw.session_id
      : (typeof raw.sessionId === 'string' ? raw.sessionId : ''),
    context_ref: typeof raw.context_ref === 'string' ? raw.context_ref : '',
    root_id: typeof raw.root_id === 'string' && raw.root_id
      ? raw.root_id
      : (typeof raw.rootId === 'string' ? raw.rootId : ''),
    last_subtask_id: typeof raw.last_subtask_id === 'string' ? raw.last_subtask_id : '',
    last_summary: typeof raw.last_summary === 'string' ? raw.last_summary : '',
    created_at: typeof raw.created_at === 'string' && raw.created_at ? raw.created_at : nowIso(),
    updated_at: typeof raw.updated_at === 'string' && raw.updated_at ? raw.updated_at : nowIso(),
  }
}

function poolEntryFromChild(childId, child) {
  const name = child?.name || child?.label || childId
  const profile = inferRoleCapabilities(`${name} ${child?.label || ''}`)
  const rootId = child?.root || child?.parent || ''
  return {
    agent_id: childId,
    name,
    role: profile.role,
    capabilities: profile.capabilities,
    status: child?.state === 'running' ? 'busy' : 'idle',
    session_id: childId,
    context_ref: poolContextRef(rootId, childId),
    root_id: rootId,
    last_subtask_id: '',
    last_summary: '',
    created_at: child?.startedAt || nowIso(),
    updated_at: child?.endedAt || child?.startedAt || nowIso(),
  }
}

// Load the pool; when the file does not exist yet (or is corrupt) seed it from
// the legacy subagent-registry children and write it once. Existing pool files
// are never re-seeded so a stopped/deleted entry can't resurrect.
function loadAgentPool(registry) {
  const disk = readJsonSafe(agentPoolPath(), null)
  if (disk && typeof disk === 'object' && disk.agents && typeof disk.agents === 'object') {
    const pool = { version: AGENT_POOL_VERSION, agents: {} }
    for (const [id, raw] of Object.entries(disk.agents)) {
      const entry = normalizePoolEntry({ ...(raw && typeof raw === 'object' ? raw : {}), agent_id: raw?.agent_id || id }, id)
      if (entry) pool.agents[entry.agent_id] = entry
    }
    return pool
  }
  const pool = { version: AGENT_POOL_VERSION, agents: {} }
  for (const [id, child] of Object.entries(registry?.children || {})) {
    if (!child || typeof child !== 'object') continue
    pool.agents[id] = poolEntryFromChild(id, child)
  }
  try { atomicWrite(agentPoolPath(), JSON.stringify(pool, null, 2)) } catch { /* ignore */ }
  return pool
}

function saveAgentPool(pool) {
  try {
    atomicWrite(agentPoolPath(), JSON.stringify(pool, null, 2))
  } catch {
    /* ignore */
  }
}

function extractSubtaskId(args) {
  const text = [args?.name, args?.description, args?.prompt]
    .filter(value => typeof value === 'string')
    .join('\n')
  const found = [...text.matchAll(SUBTASK_ID_REFERENCE_RE)].map(match => match[1])
  return found[0] || ''
}

function truncatePoolSummary(text, max = POOL_SUMMARY_MAX) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  const lines = raw.split('\n').filter(line => /^(干了什么|调用工具|改动数据|执行结果摘录)[:：]/.test(line))
  const source = lines.length ? lines.join('\n') : raw
  return source.length > max ? `${source.slice(0, max)}…` : source
}

function rootAgentFor(subagents, agent) {
  if (!agent) return agent
  try {
    const root = subagents?.rootOf?.(agent)
    if (root) return root
  } catch {
    /* fall through */
  }
  return agent
}

function service(ctx, key) {
  try {
    return ctx.get?.(key) ?? ctx[key]
  } catch {
    return undefined
  }
}

function isRootAgent(ctx, agent) {
  if (!agent) return false
  const subagents = service(ctx, 'subagents')
  if (subagents && typeof subagents.rootOf === 'function') {
    try {
      const root = subagents.rootOf(agent)
      if (root === agent) return true
      if (root) return false
    } catch {
      /* fall through to descriptor inspection */
    }
  }
  try {
    const events = agent.session?.snapshotEvents?.() || []
    return !events.some(event => event?.type === 'subagent/descriptor')
  } catch {
    return true
  }
}

function isRootSession(ctx, session) {
  try {
    const events = session?.snapshotEvents?.() || []
    return !events.some(event => event?.type === 'subagent/descriptor')
  } catch {
    return true
  }
}

// ----------------------------------------------------------------------
// Root system prompt: one complete, consultant-owned section. It replaces
// the engine's coding-agent instructions for root agents instead of merely
// appending to them. Subagents keep the normal coding/execution prompt.
// ----------------------------------------------------------------------

function buildRootStaticText() {
  return [
    PROTOCOL_TEXT.trim(),
    '【项目完整记事本】\n（会话创建后会注入最新记事本内容。）',
  ].join('\n\n')
}

// Idempotent mirror of the active protocol to $DSH_HOME/consultant/prompt.md.
// The file always holds the complete current protocol (all existing rules +
// the TASK_PLAN hard rules). Unchanged content is not rewritten; a file that
// already carries our marker is updated in place; a foreign file gets the
// protocol appended instead of being overwritten.
function syncPromptMirror() {
  const target = join(consultantRoot(), 'prompt.md')
  const current = readTextSafe(target, '')
  const next = PROTOCOL_TEXT.trim()
  if (current.trim() === next) return
  if (!current.trim()) {
    atomicWrite(target, `${next}\n`)
    return
  }
  if (current.includes(PROTOCOL_MARKER)) {
    const markerIndex = current.indexOf(PROTOCOL_MARKER)
    atomicWrite(target, `${current.slice(0, markerIndex)}${next}\n`)
    return
  }
  atomicWrite(target, `${current.trimEnd()}\n\n${next}\n`)
}

function buildNotebookContextText(state, agent) {
  let notebookPart = ''
  try {
    const enabled = sessionState(state, agent.id).notebookEnabled !== false
    if (!enabled) {
      notebookPart = '【记事本】\n记事本已关闭（可在顾问面板开启）。'
    } else {
      const content = notebookRead()
      const full = content.trim()
        ? `【项目完整记事本（供主AI维护，用户可查看）】\n${content}`
        : '【项目完整记事本】\n（当前记事本为空；系统会在后台自动整理）'
      const digest = notebookDigest()
      notebookPart = digest ? `${full}\n\n${digest}` : full
    }
  } catch {
    notebookPart = '【项目完整记事本】\n（读取失败）'
  }
  return notebookPart
}

function buildRootSystemText(state, agent) {
  const parts = [PROTOCOL_TEXT.trim(), buildNotebookContextText(state, agent)]
  try {
    const handoff = readHandoffFor(agent)
    if (handoff.trim()) parts.push(handoff)
  } catch {
    /* ignore handoff read failure */
  }
  return parts.join('\n\n')
}

// The root prompt (including the full notebook) is captured ONCE when the
// agent is created / when this plugin loads for a live root. Later assembles
// reuse the same static base text; the main AI reads notebook updates on
// demand with consultant_notebook_read instead of re-injecting the full
// notebook. Only the active TASK_PLAN block is recomputed per assemble so the
// model always sees real, current subtask ids even after context loss.
function rootPromptTextFor(host, state, agent, session) {
  if (!agent) return withActiveTaskPlan(buildRootStaticText(), host, session?.id, session)
  if (!host.rootPromptTexts) host.rootPromptTexts = new WeakMap()
  let cached = host.rootPromptTexts.get(agent)
  if (typeof cached !== 'string') {
    cached = buildRootSystemText(state, agent)
    host.rootPromptTexts.set(agent, cached)
  }
  return withActiveTaskPlan(cached, host, agent.id, agent.session)
}

function setupRootPromptSections(ctx, state, agent, host) {
  try {
    const sp = agent?.ctx?.systemPrompt
    if (!sp || typeof sp.section !== 'function') return
    if (host) {
      if (!host.promptApplied) host.promptApplied = new WeakSet()
      if (host.promptApplied.has(agent)) return
      host.promptApplied.add(agent)
    }
    // Capture the initial notebook snapshot once for this agent.
    const initialNotebook = buildNotebookContextText(state, agent)
    let initialHandoff = ''
    try { initialHandoff = readHandoffFor(agent) } catch { initialHandoff = '' }
    const initialText = [
      PROTOCOL_TEXT.trim(),
      initialNotebook,
      ...(initialHandoff.trim() ? [initialHandoff] : []),
    ].join('\n\n')
    if (host) {
      if (!host.rootPromptTexts) host.rootPromptTexts = new WeakMap()
      host.rootPromptTexts.set(agent, initialText)
    }
    // Complete section: the engine restores it as the SOLE prompt section for
    // this root agent, dropping the coding-agent defaults entirely.
    try {
      addAgentSection(ctx, host, agent, {
        name: ROOT_SYSTEM_SECTION,
        order: 10000,
        interpolate: false,
        complete: true,
        text: initialText,
      }, 'root-system section failed')
    } catch (error) {
      log(ctx, `root-system section failed: ${error?.message || error}`)
    }
    // Kept for compatibility/observability; the complete section supersedes it
    // in the final root prompt, and it still carries the live notebook.
    try {
      addAgentSection(ctx, host, agent, {
        name: 'dsh-consultant:notebook',
        order: 10400,
        interpolate: false,
        text: initialNotebook,
      }, 'root notebook section failed')
    } catch (error) {
      log(ctx, `root notebook section failed: ${error?.message || error}`)
    }
    try {
      if (initialHandoff.trim()) {
        addAgentSection(ctx, host, agent, {
          name: 'dsh-consultant:handoff',
          order: 10450,
          interpolate: false,
          text: initialHandoff,
        }, 'handoff section failed')
      }
    } catch {
      /* ignore handoff section failure */
    }
  } catch (error) {
    log(ctx, `root prompt sections failed: ${error?.message || error}`)
  }
}

// ----------------------------------------------------------------------
// Plugin lifecycle ownership
//
// Everything this plugin adds to a live Agent (prompt sections, tool
// restrictions) is owned by the plugin fiber, not by the Agent fiber. Keep
// every disposer and release it when the plugin is disabled/unloaded so the
// engine returns to its own tools and default system prompt.
// ----------------------------------------------------------------------

function onceDisposer(dispose) {
  let called = false
  return () => {
    if (called) return
    called = true
    if (typeof dispose === 'function') {
      try { dispose() } catch { /* already released with the agent fiber */ }
    }
  }
}

function addAgentSection(ctx, host, agent, definition, failureLabel) {
  const sp = agent?.ctx?.systemPrompt
  if (!sp || typeof sp.section !== 'function') return undefined
  try {
    const dispose = onceDisposer(sp.section(definition))
    if (host) {
      const id = agent?.id || '(anonymous)'
      let owners = host.sectionDisposers.get(id)
      if (!owners) {
        owners = new Set()
        host.sectionDisposers.set(id, owners)
      }
      owners.add(dispose)
    }
    return dispose
  } catch (error) {
    log(ctx, `${failureLabel}: ${error?.message || error}`)
    return undefined
  }
}

// ----------------------------------------------------------------------
// TASK_PLAN: parsed from root assistant text, cached per session, validated
// before any new subagent dispatch.
// ----------------------------------------------------------------------

function validateTaskPlan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'TASK_PLAN 不是 JSON 对象' }
  }
  const goal = typeof raw.goal === 'string' ? raw.goal.trim() : ''
  if (!goal) return { ok: false, reason: '缺少 goal' }
  if (!Array.isArray(raw.subtasks) || raw.subtasks.length === 0) {
    return { ok: false, reason: '缺少 subtasks 或 subtasks 为空' }
  }
  const ids = []
  const subtasks = []
  const seen = new Set()
  for (let i = 0; i < raw.subtasks.length; i++) {
    const item = raw.subtasks[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, reason: `subtasks[${i}] 不是对象` }
    }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(id)) {
      return { ok: false, reason: `subtasks[${i}].id 不合法` }
    }
    if (seen.has(id)) return { ok: false, reason: `子任务 id 重复：${id}` }
    for (const field of ['title', 'input', 'action', 'output', 'acceptance']) {
      const value = typeof item[field] === 'string' ? item[field].trim() : ''
      if (!value) return { ok: false, reason: `子任务 ${id} 缺少 ${field}` }
      if (TASK_PLAN_VAGUE_FIELD_RE.test(value)) {
        return { ok: false, reason: `子任务 ${id} 的 ${field} 过于笼统` }
      }
    }
    if (String(item.action).trim().length < 4) {
      return { ok: false, reason: `子任务 ${id} 的 action 过于笼统` }
    }
    if (item.depends_on !== undefined && !Array.isArray(item.depends_on)) {
      return { ok: false, reason: `子任务 ${id} 的 depends_on 不是数组` }
    }
    for (const dep of Array.isArray(item.depends_on) ? item.depends_on : []) {
      const depId = String(dep)
      if (depId === id) return { ok: false, reason: `子任务 ${id} 依赖自身` }
      if (!raw.subtasks.some(other => other && String(other.id || '').trim() === depId)) {
        return { ok: false, reason: `子任务 ${id} 的 depends_on 引用了不存在的 ${depId}` }
      }
    }
    if (item.parallelizable !== undefined && typeof item.parallelizable !== 'boolean') {
      return { ok: false, reason: `子任务 ${id} 的 parallelizable 不是布尔值` }
    }
    ids.push(id)
    const normalized = {
      id,
      title: String(item.title).trim(),
      input: String(item.input).trim(),
      action: String(item.action).trim(),
      output: String(item.output).trim(),
      acceptance: String(item.acceptance).trim(),
      depends_on: Array.isArray(item.depends_on) ? item.depends_on.map(dep => String(dep)) : [],
    }
    if (typeof item.parallelizable === 'boolean') normalized.parallelizable = item.parallelizable
    subtasks.push(normalized)
    seen.add(id)
  }
  if (ids.length === 1) {
    const single = raw.subtasks[0]
    const all = [goal, single.title, single.input, single.action, single.output, single.acceptance].join(' ')
    if (TASK_PLAN_WHOLE_RE.test(all)) {
      return { ok: false, reason: '单个子任务却是整包大任务，请按可验收的子任务拆分' }
    }
  }
  return { ok: true, ids, subtasks, goal }
}

function captureTaskPlan(host, sessionId, text) {
  const source = String(text ?? '')
  if (!source.includes('<<<TASK_PLAN')) return
  TASK_PLAN_BLOCK_RE.lastIndex = 0
  const matches = [...source.matchAll(TASK_PLAN_BLOCK_RE)]
  if (matches.length === 0) return
  let last = null
  for (const match of matches) {
    let raw
    try {
      raw = JSON.parse(String(match[1]).trim())
    } catch {
      last = { status: 'invalid', reason: 'TASK_PLAN 不是合法 JSON', ids: [], at: Date.now() }
      continue
    }
    const result = validateTaskPlan(raw)
    last = result.ok
      ? {
          status: 'valid',
          ids: result.ids,
          goal: String(raw.goal || '').trim(),
          subtasks: result.subtasks,
          at: Date.now(),
        }
      : { status: 'invalid', reason: result.reason, ids: [], at: Date.now() }
  }
  if (last) {
    host.taskPlans.set(sessionId, last)
    // Any newly captured TASK_PLAN resets the per-session dispatch-failure
    // memory: the model has provided the plan and can now reference real ids.
    host.taskPlanFailures?.delete(sessionId)
  }
}

function resolveTaskPlanForSession(host, sessionId, session) {
  if (!sessionId) return null
  const cached = host.taskPlans.get(sessionId)
  if (cached) return cached
  let events = []
  try {
    events = session?.snapshotEvents?.() || []
  } catch {
    events = []
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'assistant/message') continue
    const text = messageText(event.data?.message ?? event.data)
    if (!text.includes('<<<TASK_PLAN')) continue
    captureTaskPlan(host, sessionId, text)
    const found = host.taskPlans.get(sessionId)
    if (found) return found
  }
  return null
}

function resolveTaskPlanForAgent(host, agent) {
  if (!agent?.id) return null
  return resolveTaskPlanForSession(host, agent.id, agent.session)
}

function taskPlanTemplate() {
  return [
    '<<<TASK_PLAN',
    '{"goal":"本轮总目标","subtasks":[{"id":"T1","title":"子任务标题","input":"输入材料/约束","action":"具体动作","output":"交付物","acceptance":"验收标准","depends_on":[],"parallelizable":true}]}',
    'TASK_PLAN>>>',
  ].join('\n')
}

function formatTaskPlanIds(ids) {
  return Array.isArray(ids) && ids.length > 0 ? ids.join(', ') : '无'
}

function truncateForPrompt(value, max = 80) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

// Always rendered from the live plan state, so a plan update is visible on the
// very next assemble/model request without touching the static notebook
// snapshot cached in the root prompt.
function activeTaskPlanBlock(plan) {
  const lines = [ACTIVE_TASK_PLAN_BLOCK_BEGIN, '【当前活跃 TASK_PLAN】']
  if (!plan) {
    lines.push(
      '当前无活跃TASK_PLAN／当前可用子任务ID：无。',
      '派发前必须先输出合法 TASK_PLAN（<<<TASK_PLAN ... TASK_PLAN>>>），拿到真实子任务ID后再派发；严禁编造ID（如 I1）。',
      ACTIVE_TASK_PLAN_BLOCK_END,
    )
    return lines.join('\n')
  }
  if (plan.status !== 'valid') {
    lines.push(
      '当前TASK_PLAN校验未通过／可用ID：无。',
      `原因：${truncateForPrompt(plan.reason || '内容不完整或过于笼统', 200)}`,
      '请先输出新的完整合法 TASK_PLAN（补齐每个子任务的 id/title/input/action/output/acceptance），拿到真实子任务ID后再派发；不得继续用编造ID硬派。',
      ACTIVE_TASK_PLAN_BLOCK_END,
    )
    return lines.join('\n')
  }
  const ids = Array.isArray(plan.ids) ? plan.ids : []
  lines.push(
    `可用子任务ID：${formatTaskPlanIds(ids)}`,
    `goal：${truncateForPrompt(plan.goal, 200)}`,
    'subtasks 摘要（派发 subagent 时，name/description/prompt 必须写“子任务ID: <真实ID>”并带入对应输入/动作/输出/验收标准；严禁编造列表外ID，例如 I1）：',
  )
  const subtasks = Array.isArray(plan.subtasks) ? plan.subtasks : []
  for (const task of subtasks) {
    const parts = [
      `- ${task.id}｜${truncateForPrompt(task.title, 60)}`,
      `input：${truncateForPrompt(task.input, 60)}`,
      `action：${truncateForPrompt(task.action, 60)}`,
      `output：${truncateForPrompt(task.output, 60)}`,
      `acceptance：${truncateForPrompt(task.acceptance, 60)}`,
      `depends_on：${Array.isArray(task.depends_on) && task.depends_on.length ? task.depends_on.join(',') : '无'}`,
    ]
    if (typeof task.parallelizable === 'boolean') parts.push(`parallelizable：${task.parallelizable}`)
    lines.push(parts.join('｜'))
  }
  lines.push(
    '如果当前计划里没有对应任务（例如安装/收尾任务不在上述ID内），必须先输出新的完整 TASK_PLAN 新增子任务并拿到新的真实ID后再派发；不得直接编ID（如 I1）硬派。',
    '收到 [MISSING_SUBTASK_ID]/[TASK_PLAN_INVALID]/[NEED_TASK_PLAN]/[REPEATED_SUBTASK_ID] 时禁止原样或近似重试：改用真实ID，或先更新 TASK_PLAN 新增任务再派发。',
    ACTIVE_TASK_PLAN_BLOCK_END,
  )
  return lines.join('\n')
}

function withActiveTaskPlan(text, host, sessionId, session) {
  const base = String(text ?? '').replace(ACTIVE_TASK_PLAN_BLOCK_RE, '').trimEnd()
  const plan = sessionId ? resolveTaskPlanForSession(host, sessionId, session) : null
  return `${base}\n\n${activeTaskPlanBlock(plan)}`
}

function needTaskPlanMessage() {
  return [
    '[NEED_TASK_PLAN]',
    '派发子Agent前，必须先在同一/前一条 assistant 回复中输出合法 TASK_PLAN 标记块。正确模板：',
    '当前可用子任务ID：无',
    taskPlanTemplate(),
    '下一步：使用现有ID／先更新TASK_PLAN新增ID后再派发。当前没有任何可用ID，请先输出上述 TASK_PLAN，拿到真实子任务ID后再调用 subagent。',
    '然后在同一条消息里调用 subagent；prompt/description/name 必须写“子任务ID: <当前计划内真实ID>”，并带入该子任务的输入/动作/输出/验收标准。严禁编造不存在的ID（如 I1）或原样重试。',
    '如果是新任务/新修改：请先输出新的完整 TASK_PLAN 追加任务，拿到新的真实子任务ID后再派发；不要原样或近似重试。',
  ].join('\n')
}

function taskPlanInvalidMessage(reason, ids = []) {
  return [
    '[TASK_PLAN_INVALID]',
    `TASK_PLAN 校验未通过：${reason || '内容不完整或过于笼统'}。`,
    `当前可用子任务ID：${formatTaskPlanIds(ids)}`,
    '下一步：使用现有ID／先更新TASK_PLAN新增ID。请补齐 goal 与每个子任务的 id/title/input/action/output/acceptance，拆成可验收的子任务（不得把整包大任务塞进单个子任务），输出新的完整 TASK_PLAN；拿到真实子任务ID后再派发，禁止原样重试。正确模板：',
    taskPlanTemplate(),
    '如果是新任务/新修改：请先输出新的完整 TASK_PLAN 追加任务，拿到新的真实子任务ID后再派发；不要原样或近似重试。',
  ].join('\n')
}

function missingSubtaskIdMessage(ids, invalidIds = [], referenced = []) {
  const lines = [
    '[MISSING_SUBTASK_ID]',
    `当前可用子任务ID：${formatTaskPlanIds(ids)}`,
  ]
  if (invalidIds.length > 0) {
    lines.push(`本次使用的无效子任务ID：${[...new Set(invalidIds)].join(', ')}`)
  } else {
    lines.push('本次使用的无效子任务ID：无')
    if (referenced.length === 0) {
      lines.push('（本次没有在 prompt/description/name 中写任何“子任务ID: <id>”引用）')
    } else {
      lines.push(`（本次引用的子任务ID：${[...new Set(referenced)].join(', ')}）`)
    }
  }
  lines.push(
    '下一步（二选一，禁止原样或近似重试）：',
    '1) 改用当前可用子任务ID重新派发：prompt/description/name 必须写明“子任务ID: <真实ID>”并带入该子任务的输入/动作/输出/验收标准；',
    '2) 如果当前计划里没有对应任务，先输出新的完整 TASK_PLAN 新增该子任务，拿到新的真实子任务ID后再派发。',
    '如果是新任务/新修改：请先输出新的完整 TASK_PLAN 追加任务，拿到新的真实子任务ID后再派发；不要原样或近似重试。',
  )
  return lines.join('\n')
}

function sameDispatchFailure(previous, next) {
  if (!previous) return false
  if (previous.kind !== next.kind) return false
  const prevIds = [...(previous.invalidIds || [])].sort().join(',')
  const nextIds = [...(next.invalidIds || [])].sort().join(',')
  if (prevIds !== nextIds) return false
  // Repeating the same invalid id is the failure we must stop even when the
  // surrounding name/description was reworded (e.g. I1 -> I1).
  if (prevIds !== '') return true
  return previous.name === next.name && previous.description === next.description
}

function noteTaskPlanFailure(host, sessionId, failure) {
  if (!host.taskPlanFailures) host.taskPlanFailures = new Map()
  const now = Date.now()
  const previous = host.taskPlanFailures.get(sessionId)
  if (previous && now - previous.at <= TASK_PLAN_FAILURE_TTL_MS && sameDispatchFailure(previous, failure)) {
    return { repeated: true, previous }
  }
  host.taskPlanFailures.set(sessionId, { ...failure, at: now })
  return { repeated: false, previous: null }
}

function repeatedSubtaskIdMessage(availableIds, previous, current) {
  const prevInvalid = [...(previous.invalidIds || [])]
  const curInvalid = [...(current.invalidIds || [])]
  return [
    '[REPEATED_SUBTASK_ID]',
    `上次派发已被守卫拒绝（原错误类型：[${previous.kind}]），本次又使用了相同的无效子任务ID／相同失败类型；本次调用已被阻止，不会到达引擎执行。`,
    `上次错误详情：${previous.detail || previous.reason || '（同上）'}`,
    `上次无效子任务ID：${prevInvalid.length ? prevInvalid.join(', ') : '无'}；本次无效子任务ID：${curInvalid.length ? curInvalid.join(', ') : '无'}`,
    `当前可用子任务ID：${formatTaskPlanIds(availableIds)}`,
    '禁止原样或近似重试。必须二选一：',
    '1) 改用当前可用子任务ID重新派发：name/description/prompt 写明“子任务ID: <真实ID>”并带入该子任务的输入/动作/输出/验收标准；',
    '2) 如果当前计划里没有对应任务，先输出新的完整 TASK_PLAN 新增该子任务，拿到新的真实子任务ID后再派发。',
    '如果是新任务/新修改：请先输出新的完整 TASK_PLAN 追加任务，拿到新的真实子任务ID后再派发；不要原样或近似重试。',
    `正确模板：\n${taskPlanTemplate()}`,
  ].join('\n')
}

function assistantContentBlocks(event) {
  const data = event?.data
  const message = data?.message ?? data
  if (Array.isArray(message?.content)) return message.content
  if (Array.isArray(data?.content)) return data.content
  return []
}

function assistantHasDispatchCall(event) {
  const dispatchTools = new Set(['subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'workflow', 'spawn_teammate', 'send_message'])
  return assistantContentBlocks(event).some(block => block
    && block.type === 'tool-call'
    && dispatchTools.has(String(block.name || '')))
}

function containsSelfWorkPhraseWithoutSubagent(text) {
  const sentences = String(text ?? '').split(/[\n。！？!?；;]/)
  for (const sentence of sentences) {
    if (!EXEC_INTENT_PHRASE_RE.test(sentence)) continue
    // "派子Agent去检查"/"我让子Agent先看看" are legitimate orchestration.
    if (/子Agent|子agent|干活AI|subagent/i.test(sentence)) continue
    return true
  }
  return false
}

function maybeInjectRouteCorrection(ctx, host, sessionId, agent, event, text) {
  try {
    if (!agent || !isRootAgent(ctx, agent)) return
    if (assistantHasDispatchCall(event)) return
    if (!containsSelfWorkPhraseWithoutSubagent(text)) return
    if (typeof agent.inject !== 'function') return
    const last = host.routeCorrectionAt.get(sessionId) || 0
    if (Date.now() - last < ROUTE_CORRECTION_COOLDOWN_MS) return
    host.routeCorrectionAt.set(sessionId, Date.now())
    agent.inject({
      id: randomUUID(),
      role: 'user',
      content: [{
        type: 'text',
        text: '【后台路由纠正（非用户消息，不要复述给用户）】你没有写文件、修改文件、执行命令或任何本地实操权限。需要改动或执行时，请向对应子Agent下达具体的修改/检查指令（send_message 或 subagent），不要自己尝试修改；只读查看（read/glob/grep/web）仍然允许。并遵守 TASK_PLAN 协议。',
      }],
      source: { kind: 'consultant-route-correction', form: 'notice', summary: '路由纠正' },
    })
    log(ctx, `route correction injected for ${sessionId}`)
  } catch (error) {
    log(ctx, `route correction failed: ${error?.message || error}`)
  }
}

function messageText(message) {
  const content = message?.content ?? message?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') out.push(block.text)
  }
  return out.join('\n')
}

function eventText(event) {
  const data = event?.data
  if (!data) return ''
  if (event.type === 'user/message' || event.type === 'developer/message') return messageText(data)
  if (event.type === 'assistant/message') return messageText(data.message ?? data)
  if (event.type === 'tool/result') return messageText(data.message ?? data)
  if (event.type === 'tool/call') {
    return `${data.name || ''} ${typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '')}`
  }
  if (event.type === 'subagent/descriptor') return JSON.stringify(data)
  if (event.type === 'assistant/attempt') return messageText(data.message ?? data)
  return messageText(data)
}

function stripReasoning(value) {
  if (Array.isArray(value)) {
    return value
      .filter(item => !(item && typeof item === 'object' && ['reasoning', 'thinking', 'redacted_thinking'].includes(item.type)))
      .map(stripReasoning)
  }
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (key === 'reasoning' || key === 'thinking') continue
      out[key] = stripReasoning(item)
    }
    return out
  }
  return value
}

// ----------------------------------------------------------------------
// Structured notebook: kind-aware pages + auto-classified entry summaries.
// notebook.md stays the main AI's full-text notebook; notebook.json holds
// the classified pages (section content + auto entries) merged on every
// full overwrite so auto-collected history is never lost.
// ----------------------------------------------------------------------

const KIND_ORDER = ['novel', 'project', 'general']
const NOTEBOOK_KINDS = {
  novel: {
    title: '小说',
    sections: [
      { id: 'novel:setting', title: '设定', keywords: ['设定', '世界观', '背景', '力量体系', '地理', '时代', '社会结构', '修炼体系', '规则'] },
      { id: 'novel:plot', title: '剧情', keywords: ['剧情', '情节', '故事', '冲突', '转折', '结局', '主线', '支线', '桥段'] },
      { id: 'novel:hook', title: '钩子', keywords: ['钩子', '悬念', '开篇', '爽点', '卖点', '吸引', '反转', '期待感'] },
      { id: 'novel:outline', title: '大纲', keywords: ['大纲', '分卷', '章节安排', '结构', '节奏', '卷纲', '细纲'] },
      { id: 'novel:character', title: '人物', keywords: ['人物', '角色', '主角', '配角', '人设', '性格', '动机', '反派', '女主', '男主', '关系'] },
      { id: 'novel:foreshadow', title: '伏笔', keywords: ['伏笔', '铺垫', '暗示', '回收', '埋线'] },
      { id: 'novel:chapters', title: '章节进度', keywords: ['章节进度', '写到', '字数', '第几章', '章节', '更新进度'] },
      { id: 'novel:other', title: '其他', keywords: [] },
    ],
    defaults: { user: 'novel:plot', assistant: 'novel:outline' },
  },
  project: {
    title: '现实项目',
    sections: [
      { id: 'project:goal', title: '项目目标', keywords: ['项目目标', '目标', '需求', '目的', '预期', '验收', '要做什么'] },
      { id: 'project:problem', title: '项目问题', keywords: ['项目问题', '问题', '风险', '难点', '缺陷', 'bug', '报错', '阻塞', '故障', '异常'] },
      { id: 'project:focus', title: '主要攻克点', keywords: ['主要攻克点', '攻克点', '核心', '关键', '重点', '主要', '技术难点', '架构', '设计'] },
      { id: 'project:direction', title: '主导方向', keywords: ['主导方向', '方向', '路线', '思路', '策略', '优先级', '规划'] },
      { id: 'project:progress', title: '当前进展', keywords: ['当前进展', '进展', '已完成', '做到', '现在', '状态', '结果', '完成情况'] },
      { id: 'project:next', title: '下一步', keywords: ['下一步', '接下来', '待办', '后续', 'todo'] },
      { id: 'project:changes', title: '变更记录', keywords: ['变更记录', '变更', '修改', '更新', '新增', '删除', '提交', '调整', '重构'] },
      { id: 'project:other', title: '其他', keywords: [] },
    ],
    defaults: { user: 'project:goal', assistant: 'project:progress' },
  },
  general: {
    title: '通用',
    sections: [
      { id: 'general:overview', title: '总览', keywords: ['总览', '概览', '总结', '摘要', '整体', '全局'] },
      { id: 'general:notes', title: '记录', keywords: ['记录', '备注', '想法', '讨论', '对话', '笔记'] },
      { id: 'general:other', title: '其他', keywords: [] },
    ],
    defaults: { user: 'general:notes', assistant: 'general:overview' },
  },
}
const NOVEL_KEYWORDS = ['小说', '章节', '剧情', '人设', '主角', '配角', '反派', '伏笔', '世界观', '设定', '大纲', '故事线', '女主', '男主', '穿书', '重生', '修仙', '玄幻', '言情']
const PROJECT_KEYWORDS = ['项目', '需求', '开发', '实现', '修复', 'bug', '接口', '部署', '上线', '测试', '功能', '模块', '代码', '架构', '方案', '里程碑', '版本', '重构', '优化', '数据库', '前端', '后端', '脚本', '插件', '配置', '日志']

function structuredPath() {
  return join(consultantRoot(), 'notebook.json')
}

function notebookRead() {
  return readTextSafe(notebookPath(), '')
}

function emptyStructured() {
  const at = nowIso()
  const sections = {}
  for (const kind of KIND_ORDER) {
    for (const def of NOTEBOOK_KINDS[kind].sections) {
      sections[def.id] = { id: def.id, kind, title: def.title, content: '', entries: [], updatedAt: at }
    }
  }
  return {
    version: 1,
    kind: 'general',
    kindScores: { novel: 0, project: 0, general: 0 },
    sections,
    extras: [],
    hashes: [],
    updatedAt: at,
  }
}

function normalizeStructured(raw) {
  const out = emptyStructured()
  if (!raw || typeof raw !== 'object') return out
  out.kind = KIND_ORDER.includes(raw.kind) ? raw.kind : 'general'
  out.kindScores = { novel: 0, project: 0, general: 0, ...(raw.kindScores && typeof raw.kindScores === 'object' ? raw.kindScores : {}) }
  out.hashes = Array.isArray(raw.hashes) ? raw.hashes.filter(item => typeof item === 'string').slice(-NOTEBOOK_HASH_MAX) : []
  if (raw.sections && typeof raw.sections === 'object') {
    for (const [id, sec] of Object.entries(raw.sections)) {
      if (!sec || typeof sec !== 'object') continue
      if (!out.sections[id]) {
        out.sections[id] = {
          id,
          kind: id.split(':')[0] || out.kind,
          title: typeof sec.title === 'string' && sec.title ? sec.title : id,
          content: '',
          entries: [],
          updatedAt: nowIso(),
        }
      }
      const target = out.sections[id]
      if (typeof sec.content === 'string') target.content = sec.content
      if (typeof sec.title === 'string' && sec.title) target.title = sec.title
      if (typeof sec.updatedAt === 'string') target.updatedAt = sec.updatedAt
      if (Array.isArray(sec.entries)) {
        target.entries = sec.entries
          .filter(entry => entry && typeof entry.text === 'string')
          .slice(-NOTEBOOK_ENTRY_MAX)
      }
    }
  }
  out.extras = Array.isArray(raw.extras) ? raw.extras
    .filter(extra => extra && typeof extra.id === 'string')
    .map(extra => ({
      id: extra.id,
      kind: typeof extra.kind === 'string' ? extra.kind : out.kind,
      title: typeof extra.title === 'string' && extra.title ? extra.title : extra.id,
      content: typeof extra.content === 'string' ? extra.content : '',
      entries: Array.isArray(extra.entries) ? extra.entries.filter(entry => entry && typeof entry.text === 'string') : [],
      updatedAt: typeof extra.updatedAt === 'string' ? extra.updatedAt : nowIso(),
    })) : []
  if (typeof raw.updatedAt === 'string') out.updatedAt = raw.updatedAt
  return out
}

function loadStructured() {
  const raw = readJsonSafe(structuredPath(), null)
  if (raw && typeof raw === 'object') return normalizeStructured(raw)
  const fresh = emptyStructured()
  const md = notebookRead()
  if (md.trim()) {
    try {
      applyNotebookMarkdown(fresh, md)
    } catch {
      /* migration failure leaves an empty structured notebook */
    }
  }
  saveStructured(fresh)
  return fresh
}

function saveStructured(structured) {
  try {
    structured.updatedAt = nowIso()
    atomicWrite(structuredPath(), JSON.stringify(structured, null, 2))
  } catch (error) {
    log(undefined, `notebook.json save failed: ${error?.message || error}`)
  }
}

function cleanNotebookSource(text) {
  let s = String(text ?? '')
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
  s = s.replace(/\[\[DSH_CONSULTANT_REVIEW\]\][\s\S]*$/m, ' ')
  s = s.replace(/\[DSH_CONSULTANT_NOTEBOOK_CHECK\][\s\S]*$/m, ' ')
  s = s.replace(/\[DSH_CONSULTANT_PROTOCOL_V\d+\][\s\S]*$/m, ' ')
  s = s.replace(/<<<NOTEBOOK[\s\S]*?NOTEBOOK>>>/g, ' ')
  s = s.replace(/```[\s\S]*?```/g, ' ')
  s = s.replace(/^#{1,6}\s+/gm, '')
  s = s.replace(/[*_`>#]+/g, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  return s
}

function summarizeNotebookText(text, max = 140) {
  const s = cleanNotebookSource(text)
  if (!s) return ''
  if (s.length <= max) return s
  const cut = s.slice(0, max)
  const stops = ['。', '！', '？', '；', '. ', '! ', '? ']
  let best = -1
  for (const stop of stops) {
    const at = cut.lastIndexOf(stop)
    if (at > best) best = at + stop.length
  }
  if (best >= Math.floor(max * 0.5)) return cut.slice(0, best).trim()
  return `${cut}…`
}

function kindHitCounts(text) {
  const s = String(text || '')
  let novel = 0
  let project = 0
  for (const kw of NOVEL_KEYWORDS) if (s.includes(kw)) novel++
  for (const kw of PROJECT_KEYWORDS) if (s.includes(kw)) project++
  return { novel, project }
}

function updateKindScores(structured, text) {
  const hits = kindHitCounts(text)
  const addNovel = Math.min(hits.novel, 6)
  const addProject = Math.min(hits.project, 6)
  if (addNovel > 0) structured.kindScores.novel = (structured.kindScores.novel || 0) + addNovel
  if (addProject > 0) structured.kindScores.project = (structured.kindScores.project || 0) + addProject
  const n = structured.kindScores.novel || 0
  const p = structured.kindScores.project || 0
  let next = structured.kind
  if (n > p && n >= 3) next = 'novel'
  else if (p > n && p >= 3) next = 'project'
  else if (n < 3 && p < 3) next = 'general'
  structured.kind = next
}

function resolveSectionIdForHeading(heading, currentKind) {
  const h = String(heading || '').replace(/[#*`]/g, '').trim()
  if (!h) return ''
  const clean = h.replace(/[（(].*?[）)]/g, '').replace(/[：:]/g, '').trim()
  if (!clean) return ''
  if (/^(其他|其它|杂项|未分类)/.test(clean)) return `${currentKind}:other`
  const order = [currentKind, ...KIND_ORDER.filter(kind => kind !== currentKind)]
  for (const kind of order) {
    for (const def of NOTEBOOK_KINDS[kind].sections) {
      if (def.title === clean || def.title === h) return def.id
    }
  }
  let best = null
  for (const kind of order) {
    for (const def of NOTEBOOK_KINDS[kind].sections) {
      if (def.id.endsWith(':other')) continue
      let score = 0
      for (const kw of def.keywords) {
        if (!kw || kw.length < 2) continue
        if (clean === kw) score += 5
        else if (clean.includes(kw) || (clean.length >= 2 && kw.includes(clean))) score += 2
      }
      if (score > 0 && (!best || score > best.score)) best = { id: def.id, score }
    }
  }
  return best ? best.id : ''
}

function applyNotebookMarkdown(structured, markdown) {
  const text = String(markdown ?? '')
  updateKindScores(structured, text)
  const kind = structured.kind
  const parsed = []
  const preamble = []
  let current = null
  let fence = ''
  for (const line of text.split(/\r?\n/)) {
    // Headings inside fenced code blocks are content, not section titles.
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fence) fence = marker
      else if (fence === marker) fence = ''
      if (current) current.body.push(line)
      else preamble.push(line)
      continue
    }
    // Allow up to 3 leading spaces and h1-h6, with optional trailing hashes.
    const match = fence ? null : /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (match) {
      current = { title: match[2].trim(), body: [] }
      parsed.push(current)
    } else if (current) current.body.push(line)
    else preamble.push(line)
  }
  for (const sec of Object.values(structured.sections)) sec.content = ''
  for (const extra of structured.extras) extra.content = ''

  const applyBlock = (id, title, body) => {
    let target
    if (id) {
      target = structured.sections[id]
    } else {
      const extraId = `extra:${createHash('sha1').update(title).digest('hex').slice(0, 12)}`
      target = structured.extras.find(extra => extra.id === extraId)
      if (!target) {
        target = { id: extraId, kind, title: title.slice(0, 80), content: '', entries: [], updatedAt: nowIso() }
        structured.extras.push(target)
      }
      target.kind = kind
      target.title = title.slice(0, 80)
    }
    if (!target) return
    if (body) {
      target.content = target.content ? `${target.content}\n\n${body}` : body
      target.updatedAt = nowIso()
    }
  }

  const pre = preamble.join('\n').trim()
  if (pre) applyBlock(`${kind}:other`, '正文', pre)
  for (const item of parsed) {
    const body = item.body.join('\n').trim()
    const id = resolveSectionIdForHeading(item.title, kind)
    applyBlock(id, item.title, body)
  }
  structured.extras = structured.extras.filter(extra => String(extra.content || '').trim() || (extra.entries || []).length > 0)
  structured.updatedAt = nowIso()
}

function pickNotebookSection(structured, text, role) {
  const kind = structured.kind
  const defs = NOTEBOOK_KINDS[kind]?.sections || []
  let best = null
  for (const def of defs) {
    if (!def.keywords || def.keywords.length === 0) continue
    let score = 0
    for (const kw of def.keywords) {
      if (kw && text.includes(kw)) score += kw.length >= 3 ? 2 : 1
    }
    if (score > 0 && (!best || score > best.score)) best = { id: def.id, score }
  }
  if (best) return best.id
  return NOTEBOOK_KINDS[kind]?.defaults?.[role] || `${kind}:other`
}

function recordNotebookMessage(role, rawText, meta = {}) {
  try {
    if (meta.enabled === false) return
    const raw = String(rawText ?? '')
    if (!raw.trim()) return
    if (raw.includes(NOTEBOOK_CHECK_MARK) || raw.includes(PROTOCOL_MARKER) || raw.includes(REVIEW_MARK)) return
    if (role === 'user' && meta.sourceKind && meta.sourceKind !== 'user') return
    if (/^\s*Agent\s+\S+\s+sent a message:/i.test(raw)) return
    const cleaned = cleanNotebookSource(raw)
    if (cleaned.length < 4) return
    if (role === 'assistant' && /^(无需更新|不需要更新)[。.!！]?$/.test(cleaned)) return
    const summary = summarizeNotebookText(cleaned, 140)
    if (!summary) return
    const hash = createHash('sha1').update(summary).digest('hex')
    const structured = loadStructured()
    if (structured.hashes.includes(hash)) return
    for (const sec of [...Object.values(structured.sections), ...structured.extras]) {
      if (Array.isArray(sec.entries) && sec.entries.some(entry => entry.hash === hash || entry.text === summary)) return
    }
    updateKindScores(structured, cleaned)
    const sectionId = pickNotebookSection(structured, cleaned, role)
    const section = structured.sections[sectionId]
    if (!section) return
    const at = nowIso()
    section.entries.push({
      id: randomUUID(),
      role,
      label: role === 'user' ? '用户' : '主AI',
      text: summary,
      hash,
      seq: Number.isFinite(Number(meta.seq)) ? Number(meta.seq) : null,
      at,
      time: typeof meta.time === 'string' ? meta.time : at,
      source: meta.source || 'auto',
    })
    if (section.entries.length > NOTEBOOK_ENTRY_MAX) section.entries.splice(0, section.entries.length - NOTEBOOK_ENTRY_MAX)
    section.updatedAt = at
    structured.hashes.push(hash)
    if (structured.hashes.length > NOTEBOOK_HASH_MAX) structured.hashes.splice(0, structured.hashes.length - NOTEBOOK_HASH_MAX)
    structured.updatedAt = at
    saveStructured(structured)
  } catch (error) {
    log(undefined, `notebook auto record failed: ${error?.message || error}`)
  }
}

// Every section that ever received content should stay reachable even after
// the detected kind changes (for example project -> novel). Current-kind
// sections come first, then the remaining kinds, then unknown sections.
function notebookSectionDefs(kind, structured) {
  const seen = new Set()
  const defs = []
  const add = (def) => {
    if (!def || !def.id || seen.has(def.id)) return
    seen.add(def.id)
    defs.push(def)
  }
  for (const def of NOTEBOOK_KINDS[kind]?.sections || []) add(def)
  for (const other of KIND_ORDER) {
    if (other === kind) continue
    for (const def of NOTEBOOK_KINDS[other]?.sections || []) add(def)
  }
  for (const [id, sec] of Object.entries(structured.sections || {})) {
    if (seen.has(id)) continue
    add({ id, title: (sec && sec.title) || id, kind: (sec && sec.kind) || kind })
  }
  return defs
}

const NOTEBOOK_PAGES_BUDGET_BYTES = 30 * 1024

function trimBudgetText(text, max) {
  const value = String(text ?? '')
  return value.length > max ? value.slice(0, max) : value
}

function notebookPagesBytes(data) {
  return Buffer.byteLength(JSON.stringify(data), 'utf8')
}

// Keep the dsh-go bridge response under its 32KB budget. Text is trimmed
// before pages are dropped; current-kind pages are emitted first, so the tail
// that gets dropped is the least relevant fallback category.
function fitNotebookPagesBudget(data) {
  if (notebookPagesBytes(data) <= NOTEBOOK_PAGES_BUDGET_BYTES) return data
  const pages = data.pages
  for (let round = 0; round < 80 && notebookPagesBytes(data) > NOTEBOOK_PAGES_BUDGET_BYTES; round++) {
    let changed = false
    for (const page of pages) {
      if (page.summary && page.summary.length > 120) {
        page.summary = trimBudgetText(page.summary, Math.max(120, Math.floor(page.summary.length * 0.7)))
        changed = true
      }
      for (const entry of page.entries || []) {
        if (entry.text && entry.text.length > 80) {
          entry.text = trimBudgetText(entry.text, Math.max(80, Math.floor(entry.text.length * 0.7)))
          changed = true
        }
      }
    }
    if (!changed) break
  }
  while (pages.length > 1 && notebookPagesBytes(data) > NOTEBOOK_PAGES_BUDGET_BYTES) pages.pop()
  data.totalPages = pages.length
  pages.forEach((page, index) => { page.index = index + 1 })
  return data
}

function buildNotebookPages(structured) {
  const kind = structured.kind
  const defs = notebookSectionDefs(kind, structured)
  const pages = []
  const pushPage = (page) => {
    if (pages.length >= NOTEBOOK_PAGES_MAX) return false
    pages.push(page)
    return true
  }
  for (const def of defs) {
    const sec = structured.sections[def.id] || { content: '', entries: [] }
    const content = String(sec.content || '').trim()
    const entries = (Array.isArray(sec.entries) ? sec.entries : [])
      .filter(entry => entry && String(entry.text || '').trim())
    if (!content && entries.length === 0) continue
    let created = 0
    let contentLeft = content
    while (contentLeft && pages.length < NOTEBOOK_PAGES_MAX) {
      let chunk = contentLeft.slice(0, NOTEBOOK_PAGE_MAX_CHARS)
      contentLeft = contentLeft.slice(NOTEBOOK_PAGE_MAX_CHARS)
      if (contentLeft) chunk = `${chunk}…`
      if (!pushPage({ sectionId: def.id, title: def.title, summary: chunk, entries: [], continued: created > 0 })) break
      created++
    }
    let bucket = []
    let chars = 0
    const flush = () => {
      if (bucket.length === 0) return
      pushPage({ sectionId: def.id, title: def.title, summary: '', entries: bucket, continued: created > 0 })
      created++
      bucket = []
      chars = 0
    }
    for (const entry of entries) {
      if (pages.length >= NOTEBOOK_PAGES_MAX) break
      const text = String(entry.text || '').slice(0, 400)
      if (!text) continue
      if (bucket.length >= NOTEBOOK_PAGE_MAX_ENTRIES || chars + text.length > NOTEBOOK_PAGE_MAX_CHARS) flush()
      bucket.push({
        text,
        role: entry.role === 'user' ? 'user' : 'assistant',
        label: entry.label || (entry.role === 'user' ? '用户' : '主AI'),
        time: entry.time || entry.at || '',
      })
      chars += text.length
    }
    flush()
    if (pages.length >= NOTEBOOK_PAGES_MAX) break
  }
  // Custom headings parsed from the main AI's full notebook become extra pages.
  for (const extra of structured.extras || []) {
    if (pages.length >= NOTEBOOK_PAGES_MAX) break
    const content = String(extra.content || '').trim()
    const entries = (extra.entries || []).slice(0, NOTEBOOK_PAGE_MAX_ENTRIES).map((entry) => ({
      text: String(entry.text || '').slice(0, 400),
      role: entry.role === 'user' ? 'user' : 'assistant',
      label: entry.label || (entry.role === 'user' ? '用户' : '主AI'),
      time: entry.time || entry.at || '',
    }))
    if (!content && entries.length === 0) continue
    pushPage({
      sectionId: extra.id,
      title: extra.title || '未分类',
      summary: content ? `${content.slice(0, NOTEBOOK_PAGE_MAX_CHARS)}${content.length > NOTEBOOK_PAGE_MAX_CHARS ? '…' : ''}` : '',
      entries,
      continued: false,
    })
  }
  if (pages.length === 0) {
    pushPage({
      sectionId: 'general:overview',
      title: '记事本',
      summary: '记事本还是空的，等主AI记录一些内容吧。',
      entries: [],
      continued: false,
    })
  }
  pages.forEach((page, index) => {
    page.index = index + 1
  })
  return {
    kind,
    kindTitle: NOTEBOOK_KINDS[kind]?.title || kind,
    pages,
    totalPages: pages.length,
    updatedAt: structured.updatedAt || '',
    note: '',
  }
}

function notebookDigest() {
  try {
    const structured = loadStructured()
    const defs = NOTEBOOK_KINDS[structured.kind]?.sections || []
    const lines = []
    for (const def of defs) {
      const sec = structured.sections[def.id]
      if (!sec) continue
      const content = String(sec.content || '').trim()
      const entries = Array.isArray(sec.entries) ? sec.entries.slice(-5) : []
      if (!content && entries.length === 0) continue
      lines.push(`### ${def.title}`)
      if (content) lines.push(content.slice(0, 600))
      for (const entry of entries) lines.push(`- [${entry.label || (entry.role === 'user' ? '用户' : '主AI')}] ${entry.text}`)
    }
    if (lines.length === 0) return ''
    return `【记事本分类页（系统自动归类，项目类型：${NOTEBOOK_KINDS[structured.kind]?.title || structured.kind}）】\n${lines.join('\n')}`
  } catch {
    return ''
  }
}

function notebookWrite(content) {
  const text = String(content ?? '')
  const trimmed = text.trim()
  const existing = notebookRead()
  if (trimmed.length < 8 && existing.trim().length > trimmed.length) {
    log(undefined, `notebook overwrite skipped: content too short (${trimmed.length} chars) while existing notebook has ${existing.trim().length} chars`)
    return existing
  }
  atomicWrite(notebookPath(), text)
  try {
    const structured = loadStructured()
    applyNotebookMarkdown(structured, text)
    saveStructured(structured)
  } catch (error) {
    log(undefined, `notebook structured update failed: ${error?.message || error}`)
  }
  return text
}

// A legal notebook block must start at a line head and close at a line head.
// Inline mentions such as "用 <<<NOTEBOOK ... NOTEBOOK>>> 标记包裹" never match.
const NOTEBOOK_BLOCK_RE = /^[ \t]*<<<NOTEBOOK[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*NOTEBOOK>>>[ \t]*$/m
const NOTEBOOK_FENCE_RE = /^[ \t]*```notebook[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/m

function extractNotebookOutput(text) {
  if (typeof text !== 'string' || !text) return null
  const marker = NOTEBOOK_BLOCK_RE.exec(text)
  const fence = NOTEBOOK_FENCE_RE.exec(text)
  let match = null
  if (marker && fence) match = marker.index <= fence.index ? marker : fence
  else match = marker || fence
  if (!match) return null
  return match[1].replace(/^\s*\n/, '').replace(/\n\s*$/, '').trim()
}

// The background check uses its own markers; a legal block starts and closes at
// a line head so inline mentions of the marker never match.
const CHECK_NOTEBOOK_BLOCK_RE = /^[ \t]*<<<CONSULTANT_NOTEBOOK[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*CONSULTANT_NOTEBOOK>>>[ \t]*$/m
const CHECK_NOTEBOOK_MIN_CHARS = 8

function clipCheckText(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function isVisibleConversationText(text) {
  if (!text || !text.trim()) return false
  if (text.includes(NOTEBOOK_CHECK_MARK) || text.includes(PROTOCOL_MARKER) || text.includes(REVIEW_MARK)) return false
  if (text.includes(NOTEBOOK_CHECK_BLOCK_OPEN) || text.includes(NOTEBOOK_CHECK_BLOCK_CLOSE)) return false
  if (text.includes('<<<NOTEBOOK') || text.includes('NOTEBOOK>>>')) return false
  if (/^\s*Agent\s+\S+\s+sent a message:/i.test(text)) return false
  if (text.includes('【子Agent结果通知，不是用户新需求】')) return false
  return true
}

function collectRecentVisibleMessages(agent, limit) {
  const out = []
  let events = []
  try {
    events = agent?.session?.snapshotEvents?.() || []
  } catch {
    events = []
  }
  for (const event of Array.isArray(events) ? events : []) {
    if (!event) continue
    if (event.type === 'user/message') {
      const sourceKind = event.data?.source?.kind
      // Only real user turns: never internal notices or subagent-derived messages.
      if (sourceKind && sourceKind !== 'user') continue
      const text = messageText(event.data).trim()
      if (!isVisibleConversationText(text)) continue
      out.push({ role: '用户', text })
    } else if (event.type === 'assistant/message') {
      const text = messageText(event.data?.message ?? event.data).trim()
      if (!isVisibleConversationText(text)) continue
      out.push({ role: '主AI', text })
    }
  }
  return out.slice(-limit)
}

function buildBackgroundNotebookCheckInput(agent) {
  const notebook = clipCheckText(notebookRead().trim(), NOTEBOOK_CHECK_NOTEBOOK_MAX_CHARS)
  let digest = ''
  try {
    digest = clipCheckText(notebookDigest().trim(), NOTEBOOK_CHECK_DIGEST_MAX_CHARS)
  } catch {
    digest = ''
  }
  const recent = collectRecentVisibleMessages(agent, NOTEBOOK_CHECK_RECENT_MESSAGES)
  const recentLines = recent.map(item => `【${item.role}】\n${clipCheckText(item.text, NOTEBOOK_CHECK_MESSAGE_MAX_CHARS)}`)
  return [
    '【当前完整记事本 notebook.md】',
    notebook || '（空）',
    '',
    '【分类页摘要 notebook.json（系统自动归类）】',
    digest || '（暂无分类摘要）',
    '',
    '【最近可见对话（旧→新）】',
    ...(recentLines.length ? recentLines : ['（暂无）']),
    '',
    '请判断：是否需要根据以上最近对话新增或更新项目记事本？只输出 NO_UPDATE，或输出包裹在独立标记块中的完整最新记事本 Markdown。',
  ].join('\n')
}

function resolveNotebookCheckRoute(agent) {
  let current
  try {
    current = agent?.model?.current?.()
  } catch {
    current = undefined
  }
  const options = agent?.options && typeof agent.options === 'object' ? agent.options : {}
  const optionModel = options.model
  const provider = current?.provider
    || options.provider
    || (optionModel && typeof optionModel === 'object' ? optionModel.provider : '')
  const model = current?.model
    || (typeof optionModel === 'string' ? optionModel : optionModel?.model)
    || ''
  if (!provider || !model) return null
  return { provider: String(provider), model: String(model) }
}

function extractBackgroundNotebookUpdate(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  const match = CHECK_NOTEBOOK_BLOCK_RE.exec(text)
  if (!match) return null
  const content = match[1].replace(/^\s*\n/, '').replace(/\n\s*$/, '').trim()
  if (content.length < CHECK_NOTEBOOK_MIN_CHARS) return null
  return content
}

function scheduleNotebookCheck(ctx, state, registry, host, sessionId, delay) {
  if (!sessionId || host.disposed) return
  let check = host.notebookChecks.get(sessionId)
  if (!check) {
    check = { running: false, pending: false, timer: null, controller: null, timeoutTimer: null, disposed: false }
    host.notebookChecks.set(sessionId, check)
  }
  if (check.disposed) return
  if (check.running) {
    // Coalesce: one more pass after the in-flight check finishes.
    check.pending = true
    return
  }
  if (check.timer) clearTimeout(check.timer)
  const wait = Number.isFinite(Number(delay)) && Number(delay) >= 0 ? Number(delay) : NOTEBOOK_CHECK_DEFAULT_DEBOUNCE_MS
  check.debounceMs = wait
  check.timer = setTimeout(() => {
    check.timer = null
    runBackgroundNotebookCheck(ctx, state, registry, host, sessionId).catch((error) => {
      log(ctx, `notebook background check failed: ${error?.message || error}`)
    })
  }, wait)
  if (typeof check.timer.unref === 'function') check.timer.unref()
}

async function runBackgroundNotebookCheck(ctx, state, registry, host, sessionId) {
  const check = host.notebookChecks.get(sessionId)
  if (!check || check.disposed) return
  if (check.running) {
    check.pending = true
    return
  }
  check.running = true
  try {
    const agent = service(ctx, 'agents')?.get?.(sessionId)
    if (!agent || !isRootAgent(ctx, agent)) return
    const entry = sessionState(state, sessionId)
    if (!entry.consultantMode || entry.notebookEnabled === false) return
    const route = resolveNotebookCheckRoute(agent)
    if (!route) {
      log(ctx, `notebook background check skipped: no provider/model for ${sessionId}`)
      return
    }
    const llm = service(ctx, 'llm')
    if (!llm || typeof llm.stream !== 'function') {
      log(ctx, `notebook background check skipped: llm stream unavailable for ${sessionId}`)
      return
    }
    const controller = new AbortController()
    check.controller = controller
    check.timeoutTimer = setTimeout(() => {
      try { controller.abort() } catch { /* ignore */ }
    }, NOTEBOOK_CHECK_TIMEOUT_MS)
    if (typeof check.timeoutTimer.unref === 'function') check.timeoutTimer.unref()
    let deltaText = ''
    const blockTexts = []
    let failure = ''
    try {
      const input = buildBackgroundNotebookCheckInput(agent)
      const options = {
        provider: route.provider,
        model: route.model,
        system: NOTEBOOK_CHECK_SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: input }] }],
        maxTokens: NOTEBOOK_CHECK_MAX_TOKENS,
        sessionId,
        purpose: 'consultant-notebook-check',
        signal: controller.signal,
      }
      for await (const chunk of llm.stream(options)) {
        if (check.disposed) {
          try { controller.abort() } catch { /* ignore */ }
          failure = 'disposed'
          break
        }
        if (!chunk || typeof chunk !== 'object') continue
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          deltaText += chunk.text
        } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
          blockTexts.push(chunk.block.text)
        } else if (chunk.type === 'finish') {
          const kind = String(chunk.reason?.kind || '')
          if (kind === 'error' || kind === 'aborted') {
            failure = chunk.reason?.failure?.message || kind
          }
        }
      }
    } catch (error) {
      failure = error?.message || String(error)
    } finally {
      if (check.timeoutTimer) clearTimeout(check.timeoutTimer)
      check.timeoutTimer = null
      check.controller = null
    }
    if (failure) {
      log(ctx, `notebook background check failed for ${sessionId}: ${failure}`)
      return
    }
    const output = deltaText.trim() ? deltaText : blockTexts.join('\n')
    if (/^\s*NO_UPDATE\s*[.!]?\s*$/.test(output)) {
      log(ctx, `notebook background check: NO_UPDATE for ${sessionId}`)
      return
    }
    const update = extractBackgroundNotebookUpdate(output)
    if (update === null) {
      // Unparseable or incomplete output is dropped silently.
      log(ctx, `notebook background check: output ignored for ${sessionId} (${output.length} chars)`)
      return
    }
    const written = notebookWrite(update)
    log(ctx, `notebook background check saved for ${sessionId} (${String(written).length} chars)`)
  } finally {
    check.running = false
    if (check.pending && !check.disposed) {
      check.pending = false
      const debounce = check.debounceMs
      scheduleNotebookCheck(ctx, state, registry, host, sessionId, debounce)
    } else {
      check.pending = false
    }
  }
}

function disposeNotebookChecks(host) {
  host.disposed = true
  for (const check of host.notebookChecks.values()) {
    if (!check) continue
    check.disposed = true
    if (check.timer) clearTimeout(check.timer)
    check.timer = null
    if (check.timeoutTimer) clearTimeout(check.timeoutTimer)
    check.timeoutTimer = null
    if (check.controller) {
      try { check.controller.abort() } catch { /* ignore */ }
    }
    check.controller = null
  }
  host.notebookChecks.clear()
}

function workspaceOf(agent) {
  try {
    const cwd = agent?.session?.header?.cwd
    if (typeof cwd === 'string' && cwd.trim()) return cwd.trim()
  } catch {
    /* ignore */
  }
  try {
    const events = agent?.session?.snapshotEvents?.() || []
    for (let i = events.length - 1; i >= 0; i--) {
      const cwd = events[i]?.data?.cwd
      if (typeof cwd === 'string' && cwd.trim()) return cwd.trim()
    }
  } catch {
    /* ignore */
  }
  return 'default'
}

async function effortOptionsForAgent(ctx, agent) {
  const current = agent?.model?.current?.()
  let efforts = FALLBACK_EFFORTS
  if (current?.provider && current?.model) {
    try {
      const llm = service(ctx, 'llm')
      const info = await llm.resolveModelInfo(current.provider, current.model)
      const list = info?.reasoning?.efforts?.map(item => item.id).filter(Boolean)
      if (Array.isArray(list) && list.length > 0) efforts = list
    } catch {
      /* fallback */
    }
  }
  return efforts.map(id => ({ id, label: EFFORT_LABELS[id] || id }))
}

function effortCandidates(wanted) {
  const maps = {
    off: ['off', 'low'],
    minimal: ['minimal', 'low', 'off'],
    low: ['low', 'medium', 'off'],
    medium: ['medium', 'high', 'low'],
    high: ['high', 'medium', 'max', 'low'],
    xhigh: ['xhigh', 'max', 'high'],
    max: ['max', 'xhigh', 'high'],
  }
  return maps[wanted] || [wanted]
}

async function resolveEffort(ctx, provider, model, wanted) {
  let efforts = FALLBACK_EFFORTS
  try {
    const llm = service(ctx, 'llm')
    const info = await llm.resolveModelInfo(provider, model)
    const list = info?.reasoning?.efforts?.map(item => item.id).filter(Boolean)
    if (Array.isArray(list) && list.length > 0) efforts = list
  } catch {
    /* fallback */
  }
  return effortCandidates(wanted).find(id => efforts.includes(id)) ?? null
}

async function applyEffort(ctx, agent, wanted, shouldCancel) {
  const current = agent?.model?.current?.()
  if (!current?.provider || !current?.model) return { ok: false, reason: '当前会话还没有模型选择' }
  const resolved = await resolveEffort(ctx, current.provider, current.model, wanted)
  if (!resolved) return { ok: false, reason: `模型 ${current.model} 不支持思考强度 ${wanted}` }
  if (typeof shouldCancel === 'function' && shouldCancel()) {
    return { ok: false, reason: '插件已关闭，取消应用思考强度' }
  }
  try {
    await agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: resolved })
    return { ok: true, resolved, provider: current.provider, model: current.model }
  } catch (error) {
    return { ok: false, reason: error?.message || String(error) }
  }
}

// Only default efforts applied automatically at agent creation are tracked
// for plugin-lifecycle restoration. Explicit choices made later from the
// settings route are user choices and stay untouched when the plugin unloads.
async function applyLifecycleEffort(ctx, host, agent, wanted) {
  let previous = null
  try { previous = agent?.model?.current?.() || null } catch { previous = null }
  const result = await applyEffort(ctx, agent, wanted, () => Boolean(host?.disposed))
  if (result?.ok && agent?.id && host && !host.effortSelections.has(agent.id)) {
    host.effortSelections.set(agent.id, {
      agent,
      applied: {
        provider: result.provider,
        model: result.model,
        reasoningEffort: result.resolved,
      },
      previous: previous?.provider && previous?.model
        ? {
            provider: previous.provider,
            model: previous.model,
            ...(previous.reasoningEffort !== undefined ? { reasoningEffort: previous.reasoningEffort } : {}),
          }
        : null,
    })
  }
  return result
}

function openDb(rootId) {
  const dir = ensureDir(join(contextDir(), safeKey(rootId)))
  const db = new DatabaseSync(join(dir, 'index.db'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS raw_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      time TEXT,
      json TEXT NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
    CREATE TABLE IF NOT EXISTS children (
      child_session_id TEXT PRIMARY KEY,
      parent_session_id TEXT,
      root_session_id TEXT,
      name TEXT,
      label TEXT,
      state TEXT
    );
    CREATE TABLE IF NOT EXISTS summaries (
      child_session_id TEXT PRIMARY KEY,
      parent_session_id TEXT,
      json TEXT NOT NULL,
      text TEXT NOT NULL,
      stop_reason TEXT,
      created_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS raw_fts USING fts5(
      session_id UNINDEXED, seq UNINDEXED, kind UNINDEXED, text, tokenize='trigram'
    );
  `)
  return db
}

function closeDbs(dbMap) {
  for (const db of dbMap.values()) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
  dbMap.clear()
}

function archiveEvent(dbMap, rootId, sessionId, event) {
  if (!event || typeof event.seq !== 'number' || typeof event.type !== 'string') return
  try {
    const db = dbMap.get(rootId) || openDb(rootId)
    dbMap.set(rootId, db)
    const clean = stripReasoning(event)
    const json = JSON.stringify(clean)
    const inserted = db
      .prepare('INSERT OR IGNORE INTO raw_events (session_id, seq, type, time, json) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, event.seq, event.type, event.time || null, json)
    if (inserted.changes > 0) {
      const text = eventText(event).slice(0, MAX_FTS_TEXT)
      if (text) {
        db.prepare('INSERT INTO raw_fts (session_id, seq, kind, text) VALUES (?, ?, ?, ?)')
          .run(sessionId, event.seq, event.type, text)
      }
    }
  } catch (error) {
    log(undefined, `archive failed: ${error?.message || error}`)
  }
}

function searchContext(dbMap, rootId, query, limit = 8, childSessionId) {
  if (!query || !String(query).trim()) return []
  const db = dbMap.get(rootId) || openDb(rootId)
  dbMap.set(rootId, db)
  const text = String(query).trim()
  const match = `"${text.replaceAll('"', '""')}"`
  let rows = []
  try {
    const filter = childSessionId ? ' AND session_id = ?' : ''
    const sql = `SELECT rowid AS id, session_id, seq, kind, snippet(raw_fts, 3, '[', ']', '...', 16) AS snippet
                 FROM raw_fts WHERE raw_fts MATCH ?${filter} ORDER BY rank LIMIT ?`
    const params = childSessionId ? [match, childSessionId, limit] : [match, limit]
    rows = db.prepare(sql).all(...params).map(row => ({
      id: Number(row.id),
      sessionId: row.session_id,
      seq: Number(row.seq),
      type: row.kind,
      snippet: row.snippet,
    }))
  } catch {
    rows = []
  }
  if (rows.length > 0) return rows
  // Trigram cannot match very short terms; fall back to a literal scan.
  try {
    const like = `%${text}%`
    const filter = childSessionId ? ' AND session_id = ?' : ''
    const sql = `SELECT rowid AS id, session_id, seq, kind, substr(text, 1, 500) AS snippet
                 FROM raw_fts WHERE text LIKE ?${filter} LIMIT ?`
    const params = childSessionId ? [like, childSessionId, limit] : [like, limit]
    return db.prepare(sql).all(...params).map(row => ({
      id: Number(row.id),
      sessionId: row.session_id,
      seq: Number(row.seq),
      type: row.kind,
      snippet: row.snippet,
    }))
  } catch {
    return []
  }
}

function fetchContext(dbMap, rootId, { id, sessionId, seq, maxChars = 4000 }) {
  const db = dbMap.get(rootId) || openDb(rootId)
  dbMap.set(rootId, db)
  let row
  if (id !== undefined) {
    row = db.prepare('SELECT session_id, seq, type, json FROM raw_events WHERE rowid = ?').get(Number(id))
  } else if (sessionId && seq !== undefined) {
    row = db.prepare('SELECT session_id, seq, type, json FROM raw_events WHERE session_id = ? AND seq = ?').get(sessionId, Number(seq))
  }
  if (!row) return null
  const cap = Math.max(500, Math.min(Number(maxChars) || 4000, 20000))
  let json = row.json
  if (json.length > cap) json = json.slice(0, cap) + `\n…（已截断，剩余 ${json.length - cap} 字符；可增大 maxChars 或按 seq 分段读取）`
  return { sessionId: row.session_id, seq: Number(row.seq), type: row.type, json }
}

function archiveSnapshot(ctx, dbMap, registry, rootId, sessionId) {
  const agent = service(ctx, 'agents')?.get?.(sessionId)
  if (!agent?.session?.snapshotEvents) return
  try {
    for (const event of agent.session.snapshotEvents()) archiveEvent(dbMap, rootId, sessionId, event)
  } catch {
    /* ignore */
  }
  try {
    const entry = registry.children[sessionId]
    if (entry) {
      const db = dbMap.get(rootId) || openDb(rootId)
      dbMap.set(rootId, db)
      db.prepare(`INSERT INTO children (child_session_id, parent_session_id, root_session_id, name, label, state)
                  VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(child_session_id) DO UPDATE SET state = excluded.state`)
        .run(sessionId, entry.parent || null, rootId, entry.name || null, entry.label || null, entry.state || 'running')
    }
  } catch {
    /* ignore */
  }
}

function summarizeChild(dbMap, rootId, childSessionId, info) {
  const db = dbMap.get(rootId) || openDb(rootId)
  dbMap.set(rootId, db)
  const rows = db.prepare('SELECT seq, type, json FROM raw_events WHERE session_id = ? ORDER BY seq').all(childSessionId)
  const tools = []
  const actions = []
  const changed = []
  const resultExcerpts = []
  let finalText = ''
  for (const row of rows) {
    let event
    try {
      event = JSON.parse(row.json)
    } catch {
      continue
    }
    if (row.type === 'tool/call') {
      const toolName = event?.data?.name || 'unknown'
      if (!tools.includes(toolName)) tools.push(toolName)
      let args = event?.data?.arguments
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { /* keep string */ }
      }
      const brief = typeof args === 'string' ? args.slice(0, 140) : JSON.stringify(args ?? {}).slice(0, 140)
      actions.push(`调用 ${toolName}(${brief})`)
      if (args && typeof args === 'object') {
        const path = args.path || args.file_path || args.filePath || args.target_file
        if (typeof path === 'string') changed.push(path)
        if (typeof args.patch === 'string') {
          for (const match of args.patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) changed.push(match[1])
        }
      }
    } else if (row.type === 'assistant/message') {
      const text = messageText(event?.data?.message ?? event?.data)
      if (text.trim()) finalText = text
    } else if (row.type === 'tool/result') {
      const result = messageText(event?.data?.message ?? event?.data).trim()
      if (result && resultExcerpts.length < 5) resultExcerpts.push(result.slice(0, 160))
    }
  }
  const closing = info?.lastAssistantMessage
    ? messageText({ content: info.lastAssistantMessage })
    : ''
  if (closing.trim()) finalText = closing
  const uniqueChanged = [...new Set(changed)].slice(0, 30)
  const summary = {
    headline: actions.slice(0, 20),
    tools,
    changed: uniqueChanged,
    final: finalText.slice(0, 2000),
    stopReason: info?.stopReason || 'unknown',
  }
  const text = [
    `干了什么：${actions.slice(0, 20).join('；') || '无工具调用记录'}`,
    `调用工具：${tools.join(', ') || '无'}`,
    uniqueChanged.length ? `改动数据：${uniqueChanged.join(', ')}` : '改动数据：无文件写入记录',
    ...(resultExcerpts.length ? [`执行结果摘录：${resultExcerpts.join('；')}`] : []),
    `最终结果：${(finalText || '').slice(0, NOTEBOOK_EXCERPT_LIMIT) || '（无）'}`,
  ].join('\n')
  try {
    db.prepare(`INSERT INTO summaries (child_session_id, parent_session_id, json, text, stop_reason, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(child_session_id) DO UPDATE SET json = excluded.json, text = excluded.text, stop_reason = excluded.stop_reason, created_at = excluded.created_at`)
      .run(childSessionId, info?.parentSessionId || null, JSON.stringify(summary), text, info?.stopReason || null, nowIso())
  } catch {
    /* ignore */
  }
  return text
}

function summaryFor(dbMap, rootId, childSessionId) {
  const db = dbMap.get(rootId) || openDb(rootId)
  dbMap.set(rootId, db)
  const row = db.prepare('SELECT text FROM summaries WHERE child_session_id = ?').get(childSessionId)
  return row?.text || ''
}

function childName(registry, childSessionId) {
  const entry = registry.children[childSessionId]
  return entry?.name || entry?.label || childSessionId
}

function writeHandoff(state, ctx, registry, dbMap, agent) {
  const rootId = agent.id
  const entry = sessionState(state, rootId)
  const recent = []
  try {
    const events = agent.session?.snapshotEvents?.() || []
    for (let i = events.length - 1; i >= 0 && recent.length < 3; i--) {
      const event = events[i]
      if (event?.type !== 'user/message') continue
      const text = messageText(event.data).trim()
      if (text && !text.includes(NOTEBOOK_CHECK_MARK)) recent.unshift(text.slice(0, 500))
    }
  } catch {
    /* ignore */
  }
  const db = dbMap.get(rootId) || openDb(rootId)
  dbMap.set(rootId, db)
  let summaries = []
  try {
    summaries = db.prepare('SELECT child_session_id, text FROM summaries ORDER BY created_at DESC LIMIT 20').all()
      .map(row => `- ${childName(registry, row.child_session_id)} (${row.child_session_id}): ${String(row.text).replace(/\s+/g, ' ').slice(0, 240)}`)
  } catch {
    /* ignore */
  }
  const workspace = workspaceOf(agent)
  const workspaceKey = safeKey(workspace)
  const handoff = [
    `# DSH 顾问启动包`,
    `- 工作区: ${workspace}`,
    `- 上一活跃根会话: ${rootId}`,
    `- 生成时间: ${nowIso()}`,
    `- 已完成回合: ${entry.turns}`,
    '',
    '## 完整记事本',
    notebookRead() || '（空）',
    '',
    '## 最近用户意图（原话）',
    ...recent.map(text => `- ${text}`),
    '',
    '## 子Agent 行为摘要索引',
    ...(summaries.length ? summaries : ['（暂无）']),
    '',
    '## 原始归档',
    `- SQLite: ${join(contextDir(), safeKey(rootId), 'index.db')}`,
    '- 可按需用 consultant_context_search / consultant_context_fetch 检索；完整日志不默认塞入上下文。',
  ].join('\n')
  atomicWrite(join(handoffDir(), `${workspaceKey}.md`), handoff)
  atomicWrite(join(handoffDir(), `${workspaceKey}.json`), JSON.stringify({ rootId, updatedAt: nowIso(), workspace }, null, 2))
}

function readHandoffFor(agent) {
  const workspaceKey = safeKey(workspaceOf(agent))
  const meta = readJsonSafe(join(handoffDir(), `${workspaceKey}.json`), null)
  if (!meta || meta.rootId === agent.id) return ''
  return readTextSafe(join(handoffDir(), `${workspaceKey}.md`), '')
}

function toolNameOf(exec) {
  return exec?.name || exec?.definition?.name || ''
}

function normalizeArgs(exec) {
  const value = exec?.arguments ?? exec?.args
  if (typeof value === 'string') {
    try { return JSON.parse(value) } catch { return {} }
  }
  return value && typeof value === 'object' ? value : {}
}

function createHostState() {
  return {
    dbMap: new Map(),
    applied: new WeakSet(),
    childToRoot: new Map(),
    childNames: new Map(),
    sawAssistant: new Set(),
    pluginGeneration: 0,
    disposed: false,
    // sessionId -> { running, pending, timer, controller, timeoutTimer, disposed }
    notebookChecks: new Map(),
    // sessionId -> last parsed TASK_PLAN { status, ids, reason, goal, at }
    taskPlans: new Map(),
    // sessionId -> last rejected dispatch { key, kind, invalidIds, at, name, description, detail }
    taskPlanFailures: new Map(),
    routeCorrectionAt: new Map(),
    promptApplied: new WeakSet(),
    rootPromptTexts: new WeakMap(),
    // Plugin-owned contributions on live agents, released in plugin cleanup.
    // agentId -> Set<disposer> for system prompt sections.
    sectionDisposers: new Map(),
    // agentId -> disposer for the single active tool restriction.
    restrictDisposers: new Map(),
    // agentId -> Array<disposer> for the root-scoped tool overrides
    // (subagent / list_agents / terminate_agent). Released on cleanup.
    poolToolDisposers: new Map(),
    // agentId -> agent for releasing ACTIVE_POOL_TOOLS on cleanup.
    poolToolAgents: new Map(),
    // started.name -> pending pool metadata until subagent/start resolves the
    // child session id for a newly created agent.
    pendingPoolMeta: new Map(),
    // agentId -> { agent, applied, previous } for efforts applied at agent creation.
    effortSelections: new Map(),
    lifecycleCleaned: false,
  }
}

// Cross-instance guard: during a hot reload a new plugin instance may apply
// before the previous instance's cleanup runs. Replace the previous
// plugin-owned tool restriction instead of stacking another mask on the agent.
const ACTIVE_TOOL_RESTRICTIONS = new WeakMap()
// Same hot-reload protection for root-scoped tool overrides: a new plugin
// instance releases the previous instance's subagent/list_agents/
// terminate_agent registrations before installing its own.
const ACTIVE_POOL_TOOLS = new WeakMap()

function releaseTrackedPoolTools(agent, expectedHost) {
  const active = ACTIVE_POOL_TOOLS.get(agent)
  if (!active) return
  if (expectedHost && active.host !== expectedHost) return
  ACTIVE_POOL_TOOLS.delete(agent)
  for (const dispose of active.disposers) {
    try { dispose() } catch { /* ignore */ }
  }
}

function releaseTrackedRestriction(agent, expected) {
  const active = ACTIVE_TOOL_RESTRICTIONS.get(agent)
  if (!active) return
  if (expected && active.disposer !== expected) return
  ACTIVE_TOOL_RESTRICTIONS.delete(agent)
  try { active.disposer() } catch { /* ignore */ }
}

function disposeAgentContributions(host) {
  for (const owners of host.sectionDisposers.values()) {
    for (const dispose of owners) {
      try { dispose() } catch { /* ignore */ }
    }
  }
  host.sectionDisposers.clear()
  for (const dispose of host.restrictDisposers.values()) {
    try { dispose() } catch { /* ignore */ }
  }
  host.restrictDisposers.clear()
  if (host.poolToolDisposers) {
    for (const disposers of host.poolToolDisposers.values()) {
      for (const dispose of Array.isArray(disposers) ? disposers : []) {
        try { dispose() } catch { /* ignore */ }
      }
    }
    host.poolToolDisposers.clear()
  }
  if (host.poolToolAgents) {
    for (const agent of host.poolToolAgents.values()) {
      const active = ACTIVE_POOL_TOOLS.get(agent)
      if (active && active.host === host) ACTIVE_POOL_TOOLS.delete(agent)
    }
    host.poolToolAgents.clear()
  }
  if (host.pendingPoolMeta) host.pendingPoolMeta.clear()
  host.promptApplied = new WeakSet()
  host.rootPromptTexts = new WeakMap()
  host.taskPlanFailures?.clear()
  host.taskPlans?.clear()
  host.routeCorrectionAt?.clear()
}

async function restoreTrackedEfforts(host) {
  const records = [...host.effortSelections.values()]
  host.effortSelections.clear()
  for (const record of records) {
    try {
      const current = record.agent?.model?.current?.()
      const applied = record.applied
      if (!current || !applied) continue
      // The user may have changed the model/effort after the plugin applied
      // its default. Only undo our own selection while it is still current.
      const unchanged = current.provider === applied.provider
        && current.model === applied.model
        && (current.reasoningEffort ?? null) === (applied.reasoningEffort ?? null)
      if (!unchanged || !record.previous) continue
      await record.agent.model.select(record.previous)
    } catch {
      /* best effort; never block plugin cleanup on model restoration */
    }
  }
}

// ----------------------------------------------------------------------
// Root-scoped tool overrides backed by the Agent Pool.
//
// The engine's tools service resolves a nearer scope before a farther one, so
// registering same-name definitions through the root Agent's `agent.ctx.tools`
// shadows the engine's global `subagent` / `list_agents` tools for that root.
// The original `subagent` definition is captured first and is the only path
// used for new children (keeping the engine's background delivery, concurrency
// limit and completion notifications). Reuse goes through
// `ctx.subagents.sendMessage` and never calls the underlying spawn.
// ----------------------------------------------------------------------

function poolToolError(message) {
  const error = new Error(message)
  error.name = 'AgentPoolError'
  return error
}

function captureOriginalSubagentTool(scopeTools, globalTools, host, agent) {
  let original = host.originalSubagentTools?.get(agent)
  if (original) return original
  const candidates = []
  try {
    if (typeof globalTools?.get === 'function') candidates.push(globalTools.get('subagent'))
  } catch { /* ignore */ }
  try {
    if (typeof scopeTools?.get === 'function') candidates.push(scopeTools.get('subagent'))
  } catch { /* ignore */ }
  original = candidates.find(def => def
    && typeof def.execute === 'function'
    && def.__dshConsultantPoolTool !== true)
  if (original) {
    if (!host.originalSubagentTools) host.originalSubagentTools = new WeakMap()
    host.originalSubagentTools.set(agent, original)
  }
  return original
}

function registerPoolTools(ctx, state, registry, host, agent) {
  if (!agent || host.disposed) return
  const scopeTools = agent.ctx?.tools
  if (!scopeTools || typeof scopeTools.register !== 'function') {
    log(ctx, 'agent-scoped tools.register unavailable; agent pool tools not installed')
    return
  }
  if (host.poolToolDisposers.has(agent.id)) return
  const globalTools = service(ctx, 'tools')
  const originalSubagent = captureOriginalSubagentTool(scopeTools, globalTools, host, agent)
  if (!originalSubagent) {
    log(ctx, `original engine subagent tool not found for ${agent.id}; new children through the pool will fail with a clear error`)
  }
  // Hot reload: remove a previous plugin instance's overrides before this
  // scope registers the same names again.
  releaseTrackedPoolTools(agent)
  const deps = { ctx, state, registry, host, agent, originalSubagent }
  const definitions = [
    makePoolSubagentDefinition(deps),
    makePoolListAgentsDefinition(deps),
    makePoolTerminateAgentDefinition(deps),
  ]
  const disposers = []
  for (const definition of definitions) {
    definition.__dshConsultantPoolTool = true
    try {
      const dispose = scopeTools.register(definition)
      if (typeof dispose === 'function') disposers.push(onceDisposer(dispose))
    } catch (error) {
      log(ctx, `pool tool register failed (${definition.name}): ${error?.message || error}`)
    }
  }
  host.poolToolDisposers.set(agent.id, disposers)
  host.poolToolAgents.set(agent.id, agent)
  ACTIVE_POOL_TOOLS.set(agent, { host, disposers })
  log(ctx, `pool tools installed for root ${agent.id}: ${definitions.map(def => def.name).join(', ')}`)
}

function makePoolSubagentDefinition({ ctx, registry, host, agent, originalSubagent }) {
  const subagents = () => service(ctx, 'subagents')
  // Only expose engine route/preset fields the captured original tool actually
  // supports (its parameters come from the engine's defineTool projection).
  const originalProps = originalSubagent?.parameters?.properties
  const optionalEngineProps = {}
  const optionalDescriptions = {
    provider: '可选：新建子Agent时使用的 LLM provider（仅新建生效，需引擎支持）。',
    model: '可选：新建子Agent时使用的 model（仅新建生效）。',
    reasoning_effort: '可选：新建子Agent时的思考强度（仅新建生效）。',
    agent_preset: '可选：新建子Agent时选择的 agent preset（仅新建生效）。',
  }
  for (const [key, description] of Object.entries(optionalDescriptions)) {
    if (!originalProps || originalProps[key] !== undefined) {
      optionalEngineProps[key] = { type: 'string', description }
    }
  }
  return {
    name: 'subagent',
    host: 'independent',
    isConcurrencySafe: () => true,
    description: '派发前先调用 list_agents；若有能力匹配且 status=idle 的子Agent，必须传 target_agent_id 复用；只有无匹配或需要并行隔离时才 create_new=true 新建。'
      + ' 通过 Agent Pool 派发子任务：传 target_agent_id 时用 send_message 续派/恢复该子Agent的上下文；'
      + ' 不传 target_agent_id 且 create_new 不为 true 时，按角色/能力自动匹配当前根会话下 status=idle 的可复用子Agent；'
      + ' 只有无匹配、create_new=true 或需要并行隔离时才新建（仍受引擎并发上限约束，复用不占新增名额）。'
      + ' 子任务完成后子Agent回到 idle 并保留上下文，后续相关任务优先复用同一个子Agent。'
      + ' 取消复用用 terminate_agent(agent_id)。',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: '子任务简短描述（3-5 个词），用于展示；必须包含“子任务ID: <当前计划内真实ID>”。' },
        name: { type: 'string', description: '可选：新建子Agent时的短名称（小写字母/数字/连字符，不超过32字符；lead 保留）。' },
        prompt: { type: 'string', description: '完整任务（必须包含“子任务ID: <当前计划内真实ID>”并带入该子任务的输入/动作/输出/验收标准）。复用时会作为续派消息发送给该子Agent。' },
        ...optionalEngineProps,
        target_agent_id: { type: 'string', description: '可选：要复用/续派的子Agent的 agent_id（来自 list_agents）。传入后只复用该Agent，不新建；不存在/已停止/非 idle 会返回错误。' },
        create_new: { type: 'boolean', description: '可选，默认 false。只有无匹配或需要并行隔离时设为 true 新建子Agent；复用不占新增并发名额。' },
      },
      required: ['description', 'prompt'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          kind: { type: 'string' },
          name: { type: 'string' },
          agent_id: { type: 'string' },
          session_id: { type: 'string' },
          message_id: { type: 'string' },
          subtask_id: { type: 'string' },
          reused: { type: 'boolean' },
        },
      },
      render(_args, value) {
        if (!value || typeof value !== 'object') return [{ type: 'text', text: String(value ?? '') }]
        if (value.reused) {
          const lines = [`reused subagent ${value.name || value.agent_id || 'unknown'} (agent_id ${value.agent_id || 'unknown'})`]
          if (value.subtask_id) lines.push(`subtask_id: ${value.subtask_id}`)
          if (value.message_id) lines.push(`message_id: ${value.message_id}`)
          return [{ type: 'text', text: lines.join('\n') }]
        }
        const suffix = value.agent_id ? ` (agent_id ${value.agent_id})` : ''
        return [{ type: 'text', text: `started subagent ${value.name || 'unknown'}${suffix}` }]
      },
    },
    async execute(args, exec) {
      const caller = exec?.agent || agent
      if (!caller) throw poolToolError('[AGENT_POOL_ERROR] subagent 工具需要调用 Agent（exec.agent 缺失）。')
      const sub = subagents()
      const rootAgent = rootAgentFor(sub, caller)
      const pool = loadAgentPool(registry)
      const input = args && typeof args === 'object' ? args : {}
      const profile = inferRoleCapabilities([input.name, input.description, input.prompt]
        .filter(value => typeof value === 'string')
        .join('\n'))
      const subtaskId = extractSubtaskId(input)
      const requestedTarget = typeof input.target_agent_id === 'string' ? input.target_agent_id.trim() : ''
      const createNew = input.create_new === true

      const reuseEntry = async (entry) => {
        if (!entry) throw poolToolError('[AGENT_POOL_ERROR] 无法复用：Agent Pool 中没有对应的子Agent记录。请先调用 list_agents。')
        if (entry.root_id && rootAgent?.id && entry.root_id !== rootAgent.id) {
          throw poolToolError(`[AGENT_POOL_ERROR] 子Agent ${entry.name} (${entry.agent_id}) 不属于当前根会话，不能复用；请先调用 list_agents 查看本会话可复用的子Agent。`)
        }
        if (entry.status === 'stopped') {
          throw poolToolError(`[AGENT_POOL_ERROR] 子Agent ${entry.name} (${entry.agent_id}) 已被 terminate_agent 终止（status=stopped），不可复用；如需继续请 create_new=true 新建，或选择其他空闲子Agent。`)
        }
        if (entry.status !== 'idle') {
          throw poolToolError(`[AGENT_POOL_ERROR] 子Agent ${entry.name} (${entry.agent_id}) 当前 status=${entry.status}，不是 idle，不能复用；请等待其完成，或 create_new=true 新建。`)
        }
        if (!entry.session_id) {
          throw poolToolError(`[AGENT_POOL_ERROR] 子Agent ${entry.name} (${entry.agent_id}) 没有可用的 session_id，不能复用；请 create_new=true 新建。`)
        }
        if (!sub || typeof sub.sendMessage !== 'function') {
          throw poolToolError('[AGENT_POOL_ERROR] 引擎 subagents.sendMessage 不可用，无法复用子Agent。')
        }
        let messageId
        try {
          messageId = await sub.sendMessage(
            rootAgent,
            entry.session_id,
            [{ type: 'text', text: String(input.prompt ?? '') }],
            { signal: exec?.signal },
          )
        } catch (error) {
          throw poolToolError(`[AGENT_POOL_ERROR] 复用子Agent ${entry.name} (${entry.agent_id}) 失败：${error?.message || error}。未调用底层新建，未更改其状态。`)
        }
        entry.status = 'busy'
        if (subtaskId) entry.last_subtask_id = subtaskId
        entry.updated_at = nowIso()
        saveAgentPool(pool)
        const result = {
          kind: 'reused',
          name: entry.name,
          agent_id: entry.agent_id,
          reused: true,
          session_id: entry.session_id,
        }
        if (messageId === undefined || messageId === null) {
          // keep field absent
        } else if (typeof messageId === 'string') result.message_id = messageId
        else result.message_id = String(messageId)
        if (subtaskId) result.subtask_id = subtaskId
        return result
      }

      // 1) Explicit reuse target. Never falls back to creating a new agent.
      if (requestedTarget) {
        let entry = pool.agents[requestedTarget]
        if (!entry) {
          entry = Object.values(pool.agents).find(item => item.session_id === requestedTarget)
        }
        if (!entry) {
          throw poolToolError(`[AGENT_POOL_ERROR] 未找到 target_agent_id=${requestedTarget} 的 Agent Pool 条目；请先调用 list_agents 查看可用的 agent_id。不会默默新建。`)
        }
        return reuseEntry(entry)
      }

      // 2) Automatic capability/role match among idle children of this root.
      if (!createNew) {
        const idle = Object.values(pool.agents).filter(entry => entry
          && entry.status === 'idle'
          && entry.session_id
          && (!entry.root_id || entry.root_id === rootAgent?.id))
        const needed = new Set(profile.capabilities)
        let matched
        if (needed.size === 0) {
          // No identifiable capability in the task text: any idle child of
          // this root can continue; prefer the most recently used one.
          matched = [...idle].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0]
        } else {
          const scored = idle.map(entry => {
            const overlap = entry.capabilities.filter(capability => needed.has(capability)).length
            const roleMatch = entry.role !== 'general' && entry.role === profile.role
            return { entry, score: overlap * 2 + (roleMatch ? 1 : 0) }
          }).filter(item => item.score > 0)
          scored.sort((a, b) => b.score - a.score
            || String(b.entry.updated_at).localeCompare(String(a.entry.updated_at)))
          matched = scored[0]?.entry
        }
        if (matched) {
          log(ctx, `pool auto-reuse: ${matched.name} (${matched.agent_id}) for role=${profile.role} caps=${profile.capabilities.join(',') || 'any'}`)
          return reuseEntry(matched)
        }
      }

      // 3) New child: call the captured engine definition (never our own
      // override) so background delivery, concurrency limits and completion
      // notices stay unchanged.
      if (!originalSubagent || typeof originalSubagent.execute !== 'function') {
        throw poolToolError('[AGENT_POOL_ERROR] 未捕获到引擎原始 subagent 工具定义，无法新建子Agent；未更改 Agent Pool。')
      }
      const cleanArgs = {}
      for (const key of ['description', 'name', 'prompt', 'provider', 'model', 'reasoning_effort', 'agent_preset']) {
        if (input[key] !== undefined) cleanArgs[key] = input[key]
      }
      const originalExec = exec || { agent: caller }
      let result
      try {
        result = await originalSubagent.execute(cleanArgs, originalExec)
      } catch (error) {
        throw poolToolError(`[AGENT_POOL_ERROR] 新建子Agent失败：${error?.message || error}。未写入 Agent Pool。`)
      }
      const startedName = typeof result?.name === 'string' && result.name
        ? result.name
        : (typeof result === 'string' ? result : '')
      let sessionId = ''
      if (startedName && sub && typeof sub.resolveName === 'function') {
        try {
          const resolved = await sub.resolveName(caller, startedName, exec?.signal)
          if (typeof resolved === 'string' && resolved) sessionId = resolved
        } catch {
          /* fall back to pending metadata resolved by subagent/start */
        }
      }
      const now = nowIso()
      if (sessionId) {
        const prev = pool.agents[sessionId]
        pool.agents[sessionId] = {
          agent_id: sessionId,
          name: startedName || cleanArgs.name || prev?.name || sessionId,
          role: prev?.role && prev.role !== 'general' ? prev.role : profile.role,
          capabilities: [...new Set([...(prev?.capabilities || []), ...profile.capabilities])],
          status: 'busy',
          session_id: sessionId,
          context_ref: prev?.context_ref || poolContextRef(rootAgent?.id || '', sessionId),
          root_id: rootAgent?.id || prev?.root_id || '',
          last_subtask_id: subtaskId || prev?.last_subtask_id || '',
          last_summary: prev?.last_summary || '',
          created_at: prev?.created_at || now,
          updated_at: now,
        }
        saveAgentPool(pool)
      } else if (startedName) {
        if (!host.pendingPoolMeta) host.pendingPoolMeta = new Map()
        host.pendingPoolMeta.set(startedName, {
          root_id: rootAgent?.id || '',
          name: cleanArgs.name || startedName,
          role: profile.role,
          capabilities: profile.capabilities,
          last_subtask_id: subtaskId,
        })
      }
      const base = result && typeof result === 'object' ? { ...result } : {}
      const output = {
        ...base,
        kind: typeof base.kind === 'string' ? base.kind : 'activation',
        name: startedName || (typeof cleanArgs.name === 'string' ? cleanArgs.name : ''),
        reused: false,
      }
      if (sessionId) {
        output.agent_id = sessionId
        output.session_id = sessionId
      }
      if (subtaskId) output.subtask_id = subtaskId
      return output
    },
  }
}

function makePoolListAgentsDefinition({ ctx, registry, host, agent }) {
  const subagents = () => service(ctx, 'subagents')
  return {
    name: 'list_agents',
    host: 'independent',
    isConcurrencySafe: () => true,
    description: '列出当前子Agent树：agent_id、name、role、capabilities、status（idle|busy|stopped）、reusable、'
      + 'last_subtask_id、last_summary、session_id，以及共享 capacity（running/limit）。'
      + ' 派发前先调用本工具：reusable=true 表示 status=idle、未 stopped 且有 session_id，可用 subagent({target_agent_id}) 复用；'
      + 'running 表示工作中、inactive 表示无回合在执行；busy 表示已派发任务执行中；idle 可复用；stopped 表示已被 terminate_agent 终止、不可复用。'
      + ' 复用不占新增并发名额；没有合适空闲Agent时才 create_new=true 新建。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          running: { type: 'integer' },
          limit: { type: 'integer' },
          capacity: {
            type: 'object',
            properties: {
              running: { type: 'integer' },
              limit: { type: 'integer' },
            },
          },
          agents: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                agent_id: { type: 'string' },
                role: { type: 'string' },
                capabilities: { type: 'array', items: { type: 'string' } },
                status: { type: 'string' },
                reusable: { type: 'boolean' },
                last_subtask_id: { type: 'string' },
                last_summary: { type: 'string' },
                session_id: { type: 'string' },
                is_root: { type: 'boolean' },
              },
            },
          },
        },
      },
      render(_args, value) {
        if (!value || typeof value !== 'object') return [{ type: 'text', text: String(value ?? '') }]
        const limit = value.limit > 0 ? value.limit : 'unknown'
        const lines = [`Subagent capacity: running=${value.running}, limit=${limit}`]
        for (const item of Array.isArray(value.agents) ? value.agents : []) {
          if (item.is_root) {
            lines.push(`${item.name} [${item.status}] root agent (not reusable)`)
            continue
          }
          const caps = item.capabilities?.length ? item.capabilities.join(',') : '无'
          lines.push(`${item.name} [${item.status}] reusable=${item.reusable ? 'true' : 'false'} agent_id=${item.agent_id} role=${item.role || 'general'} caps=${caps} last_subtask_id=${item.last_subtask_id || '无'} session_id=${item.session_id || '无'}`)
          if (item.last_summary) lines.push(`  last_summary: ${truncateForPrompt(item.last_summary, 240)}`)
          else lines.push('  last_summary: （暂无）')
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(_args, exec) {
      const caller = exec?.agent || agent
      if (!caller) throw poolToolError('[AGENT_POOL_ERROR] list_agents 需要调用 Agent（exec.agent 缺失）。')
      const sub = subagents()
      const rootAgent = rootAgentFor(sub, caller)
      const rootId = rootAgent?.id || ''
      const pool = loadAgentPool(registry)
      let changed = false
      const ensureEntry = (id, fields) => {
        if (pool.agents[id]) return pool.agents[id]
        const profile = inferRoleCapabilities(`${fields.name || ''} ${fields.label || ''}`)
        pool.agents[id] = {
          agent_id: id,
          name: fields.name || id,
          role: profile.role,
          capabilities: profile.capabilities,
          status: fields.status || 'idle',
          session_id: id,
          context_ref: poolContextRef(rootId, id),
          root_id: rootId,
          last_subtask_id: '',
          last_summary: '',
          created_at: fields.createdAt || nowIso(),
          updated_at: nowIso(),
        }
        changed = true
        return pool.agents[id]
      }
      // Live descendants not yet in the pool (or hot-reloaded children).
      try {
        const live = await sub?.listDescendants?.(rootId, exec?.signal)
        for (const raw of Array.isArray(live) ? live : []) {
          if (!raw || raw.kind === 'diagnostic' || !raw.id) continue
          const label = raw.label || raw.description || ''
          const name = raw.path || raw.name || label || raw.id
          const status = raw.activity === 'running' ? 'busy' : 'idle'
          const existing = pool.agents[raw.id] || Object.values(pool.agents).find(item => item.session_id === raw.id)
          if (existing) {
            if (existing.status !== 'stopped') {
              const nextStatus = status
              if (existing.status !== nextStatus) {
                existing.status = nextStatus
                changed = true
              }
            }
            if (existing.root_id !== rootId) {
              existing.root_id = rootId
              changed = true
            }
            if ((!existing.name || existing.name === existing.agent_id) && name && name !== existing.name) {
              existing.name = name
              changed = true
            }
            if (existing.session_id !== raw.id) {
              existing.session_id = raw.id
              changed = true
            }
          } else {
            ensureEntry(raw.id, { name, label, status })
          }
        }
      } catch (error) {
        log(ctx, `pool listDescendants failed: ${error?.message || error}`)
      }
      // Registry children of this root not yet seeded into the pool.
      for (const [id, child] of Object.entries(registry.children || {})) {
        if (!child || child.root !== rootId) continue
        if (pool.agents[id]) continue
        pool.agents[id] = poolEntryFromChild(id, child)
        changed = true
      }
      if (changed) saveAgentPool(pool)

      const entries = Object.values(pool.agents)
        .filter(entry => entry && (!entry.root_id || entry.root_id === rootId))
        .sort((a, b) => {
          const rank = { idle: 0, busy: 1, stopped: 2 }
          const diff = (rank[a.status] ?? 9) - (rank[b.status] ?? 9)
          return diff !== 0 ? diff : String(b.updated_at).localeCompare(String(a.updated_at))
        })
      const agents = [{
        name: 'lead',
        agent_id: rootId,
        role: 'root',
        capabilities: [],
        status: rootAgent?.status === 'running' ? 'running' : 'idle',
        reusable: false,
        last_subtask_id: '',
        last_summary: '',
        session_id: rootId,
        is_root: true,
      }]
      for (const entry of entries) {
        agents.push({
          name: entry.name,
          agent_id: entry.agent_id,
          role: entry.role,
          capabilities: entry.capabilities,
          status: entry.status,
          reusable: entry.status === 'idle' && Boolean(entry.session_id),
          last_subtask_id: entry.last_subtask_id || '',
          last_summary: entry.last_summary || '',
          session_id: entry.session_id || '',
        })
      }
      let capacity = null
      try {
        if (typeof sub?.capacityOf === 'function') capacity = sub.capacityOf(caller)
      } catch { /* ignore */ }
      let running = capacity && Number.isFinite(Number(capacity.running)) ? Number(capacity.running) : null
      let limit = capacity && Number.isFinite(Number(capacity.limit)) ? Number(capacity.limit) : null
      if (limit === null) {
        const configured = Number(sub?.maxActiveSubagents)
        limit = Number.isFinite(configured) && configured > 0 ? configured : 0
      }
      if (running === null) running = entries.filter(entry => entry.status === 'busy').length
      return {
        running,
        limit,
        capacity: { running, limit },
        agents,
      }
    },
  }
}

function makePoolTerminateAgentDefinition({ ctx, registry, host, agent }) {
  const subagents = () => service(ctx, 'subagents')
  return {
    name: 'terminate_agent',
    host: 'independent',
    description: '显式终止 Agent Pool 中的子Agent：将记录标记为 stopped 并保留（不删除），之后不可再被复用。'
      + ' 只有本工具/用户显式操作才会标记 stopped；普通完成、失败或中止只会回到 idle。参数 agent_id 来自 list_agents。',
    parameters: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: '要终止的子Agent的 agent_id（list_agents 返回）。' },
      },
      required: ['agent_id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          agent_id: { type: 'string' },
          name: { type: 'string' },
          status: { type: 'string' },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: `terminated agent ${value?.name || value?.agent_id || 'unknown'} (agent_id ${value?.agent_id || 'unknown'}, status ${value?.status || 'stopped'})` }]
      },
    },
    async execute(args, exec) {
      const id = typeof args?.agent_id === 'string' ? args.agent_id.trim() : ''
      if (!id) throw poolToolError('[AGENT_POOL_ERROR] terminate_agent 需要 agent_id（来自 list_agents）。')
      const caller = exec?.agent || agent
      const rootAgent = rootAgentFor(subagents(), caller)
      const pool = loadAgentPool(registry)
      let entry = pool.agents[id]
      if (!entry) entry = Object.values(pool.agents).find(item => item.session_id === id)
      if (!entry) {
        throw poolToolError(`[AGENT_POOL_ERROR] Agent Pool 中不存在 agent_id=${id}；未做任何修改。请先调用 list_agents。`)
      }
      if (entry.root_id && rootAgent?.id && entry.root_id !== rootAgent.id) {
        throw poolToolError(`[AGENT_POOL_ERROR] agent_id=${id} 不属于当前根会话；未做任何修改。`)
      }
      entry.status = 'stopped'
      entry.updated_at = nowIso()
      saveAgentPool(pool)
      log(ctx, `pool terminate: ${entry.name} (${entry.agent_id}) marked stopped`)
      return { ok: true, agent_id: entry.agent_id, name: entry.name, status: 'stopped' }
    },
  }
}

export function apply(ctx, inputConfig = {}) {
  const config = inputConfig || {}
  const state = loadState(ctx, config)
  const registry = loadRegistry()
  const host = createHostState()
  host.notebookCheckDebounceMs = config.notebookCheckDebounceMs
  for (const [childId, entry] of Object.entries(registry.children)) {
    if (entry?.root) host.childToRoot.set(childId, entry.root)
  }
  // A stale "running" entry from a previous process would otherwise show up as
  // an active child in the panel; live agents keep their running state.
  try {
    let changed = false
    const agents = service(ctx, 'agents')
    for (const [childId, entry] of Object.entries(registry.children)) {
      if (!entry || entry.state !== 'running') continue
      if (agents?.get?.(childId)) continue
      entry.state = 'completed'
      entry.endedAt = entry.endedAt || nowIso()
      changed = true
    }
    if (changed) saveRegistry(registry)
  } catch {
    /* ignore */
  }
  try {
    syncPromptMirror()
    loadStructured()
  } catch (error) {
    log(ctx, `notebook/prompt bootstrap failed: ${error?.message || error}`)
  }
  log(ctx, 'apply start')

  // Final waterfall guard: a root agent's prompt is converged to the single
  // consultant-owned system section (never appended to coding defaults).
  // Child agents are left untouched. Idempotent by stable section name.
  try {
    ctx.on('system-prompt/assemble', async (...args) => {
      const [assembly, assembleContext] = args
      const next = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null
      let assembled = assembly
      if (next) {
        const result = await next()
        if (result !== undefined) assembled = result
      }
      if (host.disposed) return assembled
      try {
        if (!assembled || !Array.isArray(assembled.sections)) return assembled
        const contextAgent = assembleContext?.agent
        const contextSession = assembleContext?.session
        if (contextAgent && !isRootAgent(ctx, contextAgent)) return assembled
        if (!contextAgent && contextSession && isRootSession(ctx, contextSession) === false) return assembled
        const existing = assembled.sections.find(section => section?.name === ROOT_SYSTEM_SECTION
          || section?.name === 'dsh-consultant:protocol'
          || String(section?.text || '').includes(PROTOCOL_MARKER))
        let text
        if (contextAgent) {
          text = rootPromptTextFor(host, state, contextAgent, contextSession)
        } else {
          const base = existing && typeof existing.text === 'string' && existing.text.includes(PROTOCOL_MARKER)
            ? existing.text
            : buildRootStaticText()
          text = withActiveTaskPlan(base, host, contextSession?.id, contextSession)
        }
        const rootSection = {
          ...(existing || {}),
          name: ROOT_SYSTEM_SECTION,
          order: 10000,
          interpolate: false,
          complete: true,
          text,
        }
        return {
          ...assembled,
          sections: [rootSection],
        }
      } catch {
        return assembled
      }
    }, { global: true, prepend: true })
  } catch (error) {
    log(ctx, `assemble guard failed: ${error?.message || error}`)
  }

  // ------------------------------------------------------------------
  // Tools
  // ------------------------------------------------------------------
  const toolsService = service(ctx, 'tools')
  if (toolsService) {
    registerTools(ctx, toolsService, state, registry, host)
    try {
      ctx.effect(() => toolsService.guard(exec => guardTool(ctx, state, registry, host, exec)), 'dsh-consultant: tool guard')
    } catch (error) {
      log(ctx, `guard registration failed: ${error?.message || error}`)
    }
  } else {
    log(ctx, 'tools service unavailable at apply')
  }

  // ------------------------------------------------------------------
  // Agent lifecycle
  // ------------------------------------------------------------------
  try {
    ctx.on('agent/created', async (payload) => {
      if (host.disposed) return
      const agent = payload?.agent
      if (!agent) return
      try {
        await onAgentCreated(ctx, state, registry, host, agent)
      } catch (error) {
        log(ctx, `agent/created failed: ${error?.message || error}`)
      }
    }, { global: true })
  } catch (error) {
    log(ctx, `agent/created hook failed: ${error?.message || error}`)
  }

  // ------------------------------------------------------------------
  // Session/event: archive child logs, notebook parsing, auth phrases,
  // turn-end notebook check, handoff milestones.
  // ------------------------------------------------------------------
  try {
    ctx.on('session/event', (session, event) => {
      if (host.disposed) return
      try {
        onSessionEvent(ctx, state, registry, host, session, event)
      } catch (error) {
        log(ctx, `session/event failed: ${error?.message || error}`)
      }
    }, { global: true })
  } catch (error) {
    log(ctx, `session/event hook failed: ${error?.message || error}`)
  }

  try {
    ctx.on('subagent/start', (info) => {
      if (host.disposed) return
      try {
        onSubagentStart(ctx, state, registry, host, info)
      } catch (error) {
        log(ctx, `subagent/start failed: ${error?.message || error}`)
      }
    }, { global: true })
  } catch (error) {
    log(ctx, `subagent/start hook failed: ${error?.message || error}`)
  }

  try {
    ctx.on('subagent/end', (info) => {
      if (host.disposed) return
      try {
        onSubagentEnd(ctx, state, registry, host, info)
      } catch (error) {
        log(ctx, `subagent/end failed: ${error?.message || error}`)
      }
    }, { global: true })
  } catch (error) {
    log(ctx, `subagent/end hook failed: ${error?.message || error}`)
  }

  // ------------------------------------------------------------------
  // Parent-side compression + labels for subagent-originated messages.
  // ------------------------------------------------------------------
  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (host.disposed) return decision
      try {
        if (decision?.kind !== 'enter' || !payload?.agent) return decision
        if (!isRootAgent(ctx, payload.agent)) return decision
        let changed = false
        const messages = decision.messages.map(message => {
          const kind = message?.source?.kind
          if (kind !== 'subagent-settled' && kind !== 'agent-message') return message
          const sender = message?.source?.senderSessionId || 'unknown'
          const rootId = payload.agent.id
          const entry = registry.children[sender]
          const name = entry?.name || entry?.label || sender
          const summary = entry?.root ? summaryFor(host.dbMap, entry.root, sender) : ''
          const rawText = messageText(message)
          const compact = [
            '【子Agent结果通知，不是用户新需求】',
            `这是你手底下干活AI干的活（来自子Agent ${name}；原始日志已归档，可用 consultant_context_search / consultant_context_fetch 按需回查）`,
            summary ? `【行为摘要】\n${summary}` : '',
            `【最终结果/说明】\n${rawText.slice(0, NOTEBOOK_EXCERPT_LIMIT)}`,
          ].filter(Boolean).join('\n')
          changed = true
          return {
            ...message,
            content: [{ type: 'text', text: compact }],
          }
        })
        return changed ? { ...decision, messages } : decision
      } catch (error) {
        log(ctx, `pre-step rewrite failed: ${error?.message || error}`)
        return decision
      }
    }, { global: true })
  } catch (error) {
    log(ctx, `pre-step hook failed: ${error?.message || error}`)
  }

  // ------------------------------------------------------------------
  // Hot-reload / late apply: refresh every already-live root agent so the
  // current session immediately loses hands-on tools and gets the
  // consultant-owned root prompt.
  // ------------------------------------------------------------------
  try {
    const agents = service(ctx, 'agents')
    const list = typeof agents?.list === 'function' ? agents.list() : []
    for (const agent of Array.isArray(list) ? list : []) {
      if (!agent || !agent.id) continue
      try {
        if (!isRootAgent(ctx, agent)) continue
        setupRootPromptSections(ctx, state, agent, host)
        restrictAgentTools(ctx, agent, true, host)
        registerPoolTools(ctx, state, registry, host, agent)
      } catch (error) {
        log(ctx, `live root refresh failed (${agent.id}): ${error?.message || error}`)
      }
    }
  } catch (error) {
    log(ctx, `live root refresh failed: ${error?.message || error}`)
  }

  // ------------------------------------------------------------------
  // Message routing: reject browser/user prompts addressed to child sessions.
  // ------------------------------------------------------------------
  wrapRouting(ctx, state, host)

  // ------------------------------------------------------------------
  // HTTP routes
  // ------------------------------------------------------------------
  const webServer = service(ctx, 'webServer')
  if (webServer && typeof webServer.register === 'function') {
    const handler = makeRouteHandler(ctx, state, registry, host)
    try {
      // The dsh-go native panel reads these routes from inside the engine with a
      // plain server-side fetch (no browser cookie). Same-origin and content-type
      // guards stay in the handler; the listener only binds 127.0.0.1.
      ctx.effect(() => webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, auth: 'anonymous', handler }), 'dsh-consultant: routes')
    } catch (error) {
      log(ctx, `route registration failed: ${error?.message || error}`)
    }
  } else {
    log(ctx, 'webServer unavailable; UI routes not mounted')
  }

  // cleanup: remove every plugin-owned agent contribution, cancel background
  // notebook checks, close SQLite handles and restore wrapped functions.
  // Data files (notebook.md / notebook.json / state.json) stay on disk.
  ctx.effect(() => () => {
    if (host.lifecycleCleaned) return
    host.lifecycleCleaned = true
    disposeNotebookChecks(host)
    disposeAgentContributions(host)
    closeDbs(host.dbMap)
    try { ctx.__dshConsultantRoutingRestore?.() } catch { /* ignore */ }
    ctx.__dshConsultantRoutingRestore = undefined
    return restoreTrackedEfforts(host)
  }, 'dsh-consultant: cleanup')
}

function registerTools(ctx, tools, state, registry, host) {
  const define = (definition) => {
    try {
      const disposer = tools.register(definition)
      return disposer
    } catch (error) {
      log(ctx, `tool register failed (${definition.name}): ${error?.message || error}`)
      return () => {}
    }
  }
  const output = {
    schema: { type: 'string' },
    render(_args, value) {
      return [{ type: 'text', text: String(value ?? '') }]
    },
  }
  ctx.effect(() => define({
    name: 'consultant_notebook_read',
    description: '读取项目记事本的完整最新内容。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output,
    async execute() {
      return notebookRead() || '（记事本为空）'
    },
  }), 'dsh-consultant: notebook_read')

  ctx.effect(() => define({
    name: 'consultant_notebook_write',
    description: '用完整最新内容覆盖保存项目记事本（不做局部修改）。',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '完整的最新记事本内容' },
      },
      required: ['content'],
      additionalProperties: false,
    },
    output,
    async execute(args) {
      const content = String(args?.content ?? '')
      if (!content.trim()) return '拒绝：记事本内容为空，未覆盖保存。'
      notebookWrite(content)
      return `已按完整内容覆盖保存记事本，共 ${content.length} 字符。`
    },
  }), 'dsh-consultant: notebook_write')

  ctx.effect(() => define({
    name: 'consultant_subagent_info',
    description: '查看所有子Agent的信息、能力/可用工具清单、状态、任务进度、结果/产物摘要；可按 id 或名称过滤。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '可选：只查看某个子Agent会话 id 或名称' },
        tree: { type: 'string', description: '可选：指定根会话 id' },
      },
      additionalProperties: false,
    },
    output,
    async execute(args, exec) {
      const rootId = resolveRootForTool(ctx, registry, host, exec?.agent, args?.tree)
      if (!rootId) return '无法定位当前根会话。'
      let items = await collectSubagents(ctx, registry, host, rootId)
      const filter = typeof args?.id === 'string' ? args.id.trim() : ''
      if (filter) {
        items = items.filter(item => item.id === filter || item.name === filter)
      }
      if (!items.length) return '（暂无子Agent）'
      return JSON.stringify(items.map(item => ({
        id: item.id,
        name: item.name,
        parentSessionId: item.parentSessionId,
        state: item.state,
        status: item.status || item.state,
        tools: item.tools || [],
        capabilities: item.capabilities || null,
        progress: item.progress || null,
        summary: item.summary || '',
        startedAt: item.startedAt || '',
        endedAt: item.endedAt || '',
      })), null, 2)
    },
  }), 'dsh-consultant: subagent_info')

  ctx.effect(() => define({
    name: 'consultant_wrapup',
    description: '总对话结束收尾检查：先访问记事本，再检查当前子代理，列出可删除候选与必须保留集合，并返回一次性确认 token。用户确认后用 action:"delete" 仅删除候选；未确认默认不删除。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['inspect', 'delete'],
          description: 'inspect：先读记事本再检查子代理并生成待确认 token；delete：用户确认后删除候选',
        },
        token: { type: 'string', description: 'inspect 返回的一次性待确认 token（delete 必填）' },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: '用户确认要删除的子代理 id 列表（必须是候选集合的子集）',
        },
        confirmed: { type: 'boolean', description: '用户已明确确认删除时为 true；未确认不删除' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output,
    async execute(args, exec) {
      const result = await runWrapup(ctx, state, registry, host, args, exec)
      return JSON.stringify(result, null, 2)
    },
  }), 'dsh-consultant: wrapup')

  ctx.effect(() => define({
    name: 'consultant_context_summary',
    description: '查看当前或指定根会话下子Agent的行为摘要列表。',
    parameters: {
      type: 'object',
      properties: {
        childSessionId: { type: 'string' },
        tree: { type: 'string' },
      },
      additionalProperties: false,
    },
    output,
    async execute(args, exec) {
      const agent = exec?.agent
      const rootId = resolveRootForTool(ctx, registry, host, agent, args?.tree)
      if (!rootId) return '无法定位当前根会话。'
      const db = host.dbMap.get(rootId) || openDb(rootId)
      host.dbMap.set(rootId, db)
      try {
        const rows = args?.childSessionId
          ? db.prepare('SELECT child_session_id, text FROM summaries WHERE child_session_id = ?').all(args.childSessionId)
          : db.prepare('SELECT child_session_id, text FROM summaries ORDER BY created_at DESC LIMIT 30').all()
        if (!rows.length) return '（暂无子Agent 行为摘要）'
        return rows.map(row => `【${row.child_session_id}】\n${row.text}`).join('\n\n')
      } catch {
        return '（读取摘要失败）'
      }
    },
  }), 'dsh-consultant: context_summary')

  ctx.effect(() => define({
    name: 'consultant_context_search',
    description: '在本地 SQLite/FTS5 归档中检索子Agent工具日志和行为摘要，不把全量日志塞进上下文。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
        childSessionId: { type: 'string' },
        tree: { type: 'string' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output,
    async execute(args, exec) {
      const rootId = resolveRootForTool(ctx, registry, host, exec?.agent, args?.tree)
      if (!rootId) return '无法定位当前根会话。'
      const rows = searchContext(host.dbMap, rootId, args?.query, Math.max(1, Math.min(Number(args?.limit) || 8, 30)), args?.childSessionId)
      if (!rows.length) return '没有匹配结果。'
      return rows.map(row => `[ref=${row.id} seq=${row.seq} type=${row.type} session=${row.sessionId}] ${row.snippet}`).join('\n')
    },
  }), 'dsh-consultant: context_search')

  ctx.effect(() => define({
    name: 'consultant_context_fetch',
    description: '按检索结果 ref 或 (sessionId, seq) 取回原始事件 JSON（默认截断）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'number' },
        sessionId: { type: 'string' },
        seq: { type: 'number' },
        maxChars: { type: 'number' },
        tree: { type: 'string' },
      },
      additionalProperties: false,
    },
    output,
    async execute(args, exec) {
      const rootId = resolveRootForTool(ctx, registry, host, exec?.agent, args?.tree)
      if (!rootId) return '无法定位当前根会话。'
      const row = fetchContext(host.dbMap, rootId, args || {})
      if (!row) return '没有找到对应的原始事件。'
      return `session=${row.sessionId} seq=${row.seq} type=${row.type}\n${row.json}`
    },
  }), 'dsh-consultant: context_fetch')
}

function resolveRootForTool(ctx, registry, host, agent, requestedTree) {
  const currentRoot = agent ? (host.childToRoot.get(agent.id) || agent.id) : null
  if (!requestedTree) return currentRoot
  if (currentRoot && requestedTree === currentRoot) return currentRoot
  const requested = registry.roots?.[requestedTree]
  const currentInfo = currentRoot ? registry.roots?.[currentRoot] : null
  const currentWs = currentRoot ? workspaceOf(agent) : null
  if (requested && currentRoot && requested.workspace === (currentInfo?.workspace || currentWs)) return requestedTree
  return currentRoot
}

async function onAgentCreated(ctx, state, registry, host, agent) {
  if (host.disposed) return
  if (host.applied.has(agent)) return
  host.applied.add(agent)
  const root = isRootAgent(ctx, agent)
  const isChild = !root
  if (!isChild) {
    try { registry.roots[agent.id] = { workspace: workspaceOf(agent), createdAt: nowIso() } } catch { /* ignore */ }
    try { saveRegistry(registry) } catch { /* ignore */ }
    // Root scope: complete consultant system prompt (overrides the engine's
    // coding-agent prompt) + live notebook/handoff, idempotent per agent.
    setupRootPromptSections(ctx, state, agent, host)
    restrictAgentTools(ctx, agent, true, host)
    registerPoolTools(ctx, state, registry, host, agent)
    // Main effort applies only to a brand-new root without a recorded selection.
    try {
      const events = agent.session?.snapshotEvents?.() || []
      const hasSelection = events.some(event => event?.type === 'model/selection')
      if (!hasSelection) {
        const entry = sessionState(state, agent.id)
        const result = await applyLifecycleEffort(ctx, host, agent, entry.mainEffort)
        if (!result.ok) log(ctx, `main effort not applied: ${result.reason}`)
      }
    } catch (error) {
      log(ctx, `main effort failed: ${error?.message || error}`)
    }
  } else {
    // Child scope: leaf-only role and explicit sub effort.
    try {
      addAgentSection(ctx, host, agent, {
        name: 'dsh-consultant:child-role',
        order: 10400,
        interpolate: false,
        text: '【子Agent（干活AI）规则】\n你只负责执行主AI下发的任务，不直接面对用户，不得自行创建子Agent。需求不清、范围变化或需要改目标时必须停止并交回主AI处理，不得自行重定义需求。保留完整上下文；只把结果和必要说明交回主AI。',
      }, 'child prompt section failed')
    } catch (error) {
      log(ctx, `child prompt section failed: ${error?.message || error}`)
    }
    restrictAgentTools(ctx, agent, false, host)
    try {
      const entry = sessionState(state, host.childToRoot.get(agent.id) || agent.id)
      const result = await applyLifecycleEffort(ctx, host, agent, entry.subEffort)
      if (!result.ok) log(ctx, `sub effort not applied: ${result.reason}`)
    } catch (error) {
      log(ctx, `sub effort failed: ${error?.message || error}`)
    }
  }
}

function restrictAgentTools(ctx, agent, root, host) {
  try {
    const tools = service(ctx, 'tools')
    const scopeTools = agent.ctx?.tools || tools
    if (!scopeTools || typeof scopeTools.restrict !== 'function') return
    if (host?.disposed) return
    if (host?.restrictDisposers.has(agent.id)) return
    // Replace any restriction left by an earlier plugin instance (hot reload)
    // so masks never accumulate on the same agent.
    releaseTrackedRestriction(agent)
    const all = typeof tools?.getAll === 'function'
      ? tools.getAll(agent).map(def => def?.name).filter(Boolean)
      : []
    let rawDisposer
    if (root) {
      const allow = [...MAIN_ALLOW].filter(name => all.includes(name))
      try {
        rawDisposer = scopeTools.restrict({ allow })
      } catch (error) {
        // Some registries may not consider a name "inherited"; fall back to a
        // deny mask so the main AI still loses every non-allowed tool.
        const deny = all.filter(name => !MAIN_ALLOW.has(name) && name !== 'run_code')
        if (deny.length > 0) rawDisposer = scopeTools.restrict({ deny })
        else throw error
      }
    } else {
      rawDisposer = scopeTools.restrict({ deny: CHILD_DENY })
    }
    if (typeof rawDisposer === 'function') {
      const baseDisposer = onceDisposer(rawDisposer)
      let tracked
      tracked = () => {
        baseDisposer()
        const active = ACTIVE_TOOL_RESTRICTIONS.get(agent)
        if (active && active.disposer === tracked) ACTIVE_TOOL_RESTRICTIONS.delete(agent)
      }
      if (host) host.restrictDisposers.set(agent.id, tracked)
      ACTIVE_TOOL_RESTRICTIONS.set(agent, { disposer: tracked, host })
    }
  } catch (error) {
    log(ctx, `restrict failed: ${error?.message || error}`)
  }
}

function guardTool(ctx, state, registry, host, exec) {
  if (host.disposed) return undefined
  const agent = exec?.agent
  if (!agent) return undefined
  const name = toolNameOf(exec)
  if (!name) return undefined
  if (isRootAgent(ctx, agent)) {
    if (!MAIN_ALLOW.has(name)) {
      return '该工具不在主AI白名单内：主AI可以只读查看文件/联网、管理子Agent与记事本，但没有写文件、改文件或执行命令权限；请交给子Agent执行。'
    }
    if (DELEGATION_TOOLS.has(name)) {
      const entry = sessionState(state, agent.id)
      if (!entry.authorized) {
        return '需要用户明确说“开始执行”或点击“确认执行方案”后，才能指挥子Agent执行。'
      }
    }
    // New subagent dispatch requires a valid TASK_PLAN captured from the
    // assistant's own text, and the call must reference a planned subtask id.
    // send_message rework keeps its existing rule below.
    if (name === 'subagent' || name === 'subagent_fork') {
      const plan = resolveTaskPlanForAgent(host, agent)
      const args = normalizeArgs(exec)
      const referenceText = [args.prompt, args.description, args.name, args.task]
        .filter(value => typeof value === 'string')
        .join('\n')
      const referenced = [...new Set(
        [...referenceText.matchAll(SUBTASK_ID_REFERENCE_RE)].map(match => match[1]),
      )]
      const planValid = plan?.status === 'valid' && Array.isArray(plan.ids)
      const planIds = planValid ? [...plan.ids] : []
      // Any referenced id that is not in the current plan (or no reference at
      // all) rejects the call; all bogus ids and the available ids are echoed.
      const invalidIds = referenced.filter(id => !planIds.includes(id))
      const dispatchName = typeof args.name === 'string' ? args.name : ''
      const dispatchDescription = typeof args.description === 'string' ? args.description : ''
      const reject = (kind, detail, buildMessage) => {
        const failure = {
          key: `${kind}|${invalidIds.join(',')}|${dispatchName}|${dispatchDescription}`,
          kind,
          invalidIds,
          name: dispatchName,
          description: dispatchDescription,
          detail,
          availableIds: planIds,
        }
        const outcome = noteTaskPlanFailure(host, agent.id, failure)
        if (outcome.repeated) {
          return repeatedSubtaskIdMessage(planIds, outcome.previous, failure)
        }
        return buildMessage()
      }
      if (!plan) {
        return reject('NEED_TASK_PLAN', '派发子Agent前，必须先输出合法 TASK_PLAN 标记块。', () => needTaskPlanMessage())
      }
      if (!planValid) {
        const detail = String(plan.reason || '内容不完整或过于笼统')
        return reject('TASK_PLAN_INVALID', detail, () => taskPlanInvalidMessage(detail, planIds))
      }
      if (referenced.length === 0 || invalidIds.length > 0) {
        const detail = invalidIds.length > 0
          ? `使用了不在当前 TASK_PLAN 中的子任务ID：${invalidIds.join(', ')}`
          : '未在 prompt/description/name 中写任何“子任务ID: <id>”引用'
        return reject('MISSING_SUBTASK_ID', detail, () => missingSubtaskIdMessage(planIds, invalidIds, referenced))
      }
      // A valid dispatch clears the failure memory for this root session.
      host.taskPlanFailures?.delete(agent.id)
    }
    if (name === 'send_message') {
      const args = normalizeArgs(exec)
      const target = String(args.agent || args.target || args.name || '')
      const targetEntry = target
        ? (registry.children[target] || Object.values(registry.children).find(entry => entry?.name === target || entry?.label === target))
        : undefined
      if (targetEntry) {
        const targetKey = Object.keys(registry.children).find(key => registry.children[key] === targetEntry) || target
        const rootEntry = sessionState(state, agent.id)
        const count = Number(rootEntry.rework[targetKey] || rootEntry.rework[target] || 0)
        if (count >= 2) return '同一个子Agent最多返工 2 轮；请让主AI重新拆解或换用新的子Agent。'
        rootEntry.rework[targetKey] = count + 1
        saveState(state)
      }
    }
  } else if (CHILD_DENY.includes(name)) {
    return '子Agent不得再创建子Agent，不得修改项目记事本，也不得调用收尾检查工具。'
  }
  return undefined
}

function applyPendingPoolMeta(host, registry, sessionId, name) {
  if (!sessionId || !name || !host.pendingPoolMeta?.size) return
  const pending = host.pendingPoolMeta.get(name)
  if (!pending) return
  host.pendingPoolMeta.delete(name)
  const pool = loadAgentPool(registry)
  const now = nowIso()
  const existing = pool.agents[sessionId] || Object.values(pool.agents).find(item => item.session_id === sessionId)
  if (existing) {
    if (pending.last_subtask_id) existing.last_subtask_id = pending.last_subtask_id
    if (existing.name === existing.agent_id) existing.name = name
    if (!existing.root_id) existing.root_id = pending.root_id
    existing.updated_at = now
  } else {
    const profile = inferRoleCapabilities(`${name} ${pending.name || ''}`)
    pool.agents[sessionId] = {
      agent_id: sessionId,
      name,
      role: pending.role || profile.role,
      capabilities: [...new Set([...(pending.capabilities || []), ...profile.capabilities])],
      status: 'busy',
      session_id: sessionId,
      context_ref: poolContextRef(pending.root_id || '', sessionId),
      root_id: pending.root_id || '',
      last_subtask_id: pending.last_subtask_id || '',
      last_summary: '',
      created_at: now,
      updated_at: now,
    }
  }
  saveAgentPool(pool)
}

function updateAgentPoolOnStart(ctx, host, registry, info) {
  if (!info?.id) return
  const pool = loadAgentPool(registry)
  const now = nowIso()
  const root = host.childToRoot.get(info.id)
    || host.childToRoot.get(info.parentSessionId)
    || info.parentSessionId
    || ''
  const child = registry.children?.[info.id] || {}
  let entry = pool.agents[info.id] || Object.values(pool.agents).find(item => item.session_id === info.id)
  if (entry) {
    if (entry.status !== 'stopped') {
      entry.status = 'busy'
      entry.updated_at = now
    }
    if (!entry.session_id) entry.session_id = info.id
    if (!entry.root_id) entry.root_id = root
    if (!entry.context_ref) entry.context_ref = poolContextRef(root, info.id)
    const knownName = child.name && child.name !== info.id ? child.name : ''
    if (knownName && entry.name === entry.agent_id) entry.name = knownName
    const pending = host.pendingPoolMeta?.get(entry.name)
    if (pending) {
      if (pending.last_subtask_id) entry.last_subtask_id = pending.last_subtask_id
      host.pendingPoolMeta.delete(entry.name)
    }
    saveAgentPool(pool)
    return
  }
  const name = child.name && child.name !== info.id
    ? child.name
    : (host.childNames.get(info.id) || info.id)
  const profile = inferRoleCapabilities(`${name} ${child.label || ''}`)
  let pendingKey = name
  let pending = host.pendingPoolMeta?.get(name)
  if (!pending && host.pendingPoolMeta?.size) {
    // Best effort: one unresolved new-child dispatch for this root.
    const matches = [...host.pendingPoolMeta.entries()]
      .filter(([, meta]) => !meta.root_id || meta.root_id === root)
    if (matches.length === 1) {
      pendingKey = matches[0][0]
      pending = matches[0][1]
    }
  }
  if (pending) host.pendingPoolMeta.delete(pendingKey)
  pool.agents[info.id] = {
    agent_id: info.id,
    name: pending?.name || name,
    role: pending?.role || profile.role,
    capabilities: [...new Set([...(pending?.capabilities || []), ...profile.capabilities])],
    status: 'busy',
    session_id: info.id,
    context_ref: poolContextRef(root, info.id),
    root_id: root,
    last_subtask_id: pending?.last_subtask_id || '',
    last_summary: '',
    created_at: now,
    updated_at: now,
  }
  saveAgentPool(pool)
}

function updateAgentPoolOnEnd(ctx, host, registry, info, summaryText) {
  if (!info?.id) return
  const pool = loadAgentPool(registry)
  const now = nowIso()
  const child = registry.children?.[info.id] || {}
  const root = child.root
    || host.childToRoot.get(info.id)
    || host.childToRoot.get(info.parentSessionId)
    || info.parentSessionId
    || ''
  let entry = pool.agents[info.id] || Object.values(pool.agents).find(item => item.session_id === info.id)
  if (!entry) {
    const name = child.name && child.name !== info.id
      ? child.name
      : (host.childNames.get(info.id) || info.id)
    const profile = inferRoleCapabilities(name)
    entry = {
      agent_id: info.id,
      name,
      role: profile.role,
      capabilities: profile.capabilities,
      status: 'idle',
      session_id: info.id,
      context_ref: poolContextRef(root, info.id),
      root_id: root,
      last_subtask_id: '',
      last_summary: '',
      created_at: child.startedAt || now,
      updated_at: now,
    }
    pool.agents[info.id] = entry
  }
  // A normal completion/failure/abort only returns the child to idle. A
  // child explicitly terminated through terminate_agent stays stopped.
  if (entry.status !== 'stopped') entry.status = 'idle'
  if (!entry.session_id) entry.session_id = info.id
  if (!entry.root_id) entry.root_id = root
  if (!entry.context_ref) entry.context_ref = poolContextRef(root, info.id)
  const summary = truncatePoolSummary(summaryText || '')
  if (summary) entry.last_summary = summary
  entry.updated_at = now
  saveAgentPool(pool)
}

function onSubagentStart(ctx, state, registry, host, info) {
  if (host.disposed) return
  if (!info?.id) return
  const root = host.childToRoot.get(info.parentSessionId) || info.parentSessionId
  host.childToRoot.set(info.id, root)
  host.childNames.set(info.id, info.id)
  if (!registry.children[info.id]) registry.children[info.id] = {}
  const entry = registry.children[info.id]
  entry.root = root
  entry.parent = info.parentSessionId
  entry.name = entry.name || info.id
  entry.state = 'running'
  entry.startedAt = nowIso()
  if (root && !registry.roots[root]) {
    const parentAgent = service(ctx, 'agents')?.get?.(info.parentSessionId)
    registry.roots[root] = { workspace: parentAgent ? workspaceOf(parentAgent) : 'default', createdAt: nowIso() }
  }
  saveRegistry(registry)
  try {
    const db = host.dbMap.get(root) || openDb(root)
    host.dbMap.set(root, db)
    db.prepare(`INSERT INTO children (child_session_id, parent_session_id, root_session_id, name, label, state)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(child_session_id) DO UPDATE SET state = excluded.state`)
      .run(info.id, info.parentSessionId || null, root, entry.name || info.id, entry.label || null, 'running')
  } catch {
    /* ignore */
  }
  archiveSnapshot(ctx, host.dbMap, registry, root, info.id)
  // Resolve the display name from the live catalog when it is already visible.
  try {
    const subagents = service(ctx, 'subagents')
    if (subagents && typeof subagents.listDescendants === 'function') {
      Promise.resolve(subagents.listDescendants(root)).then(list => {
        if (host.disposed) return
        const found = Array.isArray(list) ? list.find(item => (item?.id || item?.sessionId || item?.path) === info.id || item?.sessionId === info.id) : null
        if (found) {
          const name = found.name || found.path || found.label || info.id
          if (name) {
            host.childNames.set(info.id, name)
            if (registry.children[info.id]) {
              registry.children[info.id].name = name
              registry.children[info.id].label = found.label || entry.label || ''
              saveRegistry(registry)
            }
            applyPendingPoolMeta(host, registry, info.id, name)
          }
        }
      }).catch(() => {})
    }
  } catch {
    /* ignore */
  }
  updateAgentPoolOnStart(ctx, host, registry, info)
}

function onSubagentEnd(ctx, state, registry, host, info) {
  if (host.disposed) return
  if (!info?.id) return
  const entry = registry.children[info.id] || (registry.children[info.id] = { root: host.childToRoot.get(info.parentSessionId) || info.parentSessionId })
  entry.state = 'completed'
  entry.endedAt = nowIso()
  const root = entry.root || host.childToRoot.get(info.id) || info.parentSessionId
  try {
    const summaryText = summarizeChild(host.dbMap, root, info.id, info)
    updateAgentPoolOnEnd(ctx, host, registry, info, summaryText)
  } catch (error) {
    log(ctx, `summarize failed: ${error?.message || error}`)
    try { updateAgentPoolOnEnd(ctx, host, registry, info, '') } catch { /* ignore */ }
  }
  try {
    const db = host.dbMap.get(root) || openDb(root)
    host.dbMap.set(root, db)
    db.prepare('UPDATE children SET state = ? WHERE child_session_id = ?').run('completed', info.id)
  } catch {
    /* ignore */
  }
  if (entry.parent) {
    try {
      const rootState = sessionState(state, root)
      rootState.rework[info.id] = 0
      saveState(state)
    } catch {
      /* ignore */
    }
  }
  saveRegistry(registry)
}

function onSessionEvent(ctx, state, registry, host, session, event) {
  if (host.disposed) return
  const sessionId = session?.id
  if (!sessionId || !event) return
  const rootId = host.childToRoot.get(sessionId)
  if (rootId) {
    archiveEvent(host.dbMap, rootId, sessionId, event)
  }
  const child = Boolean(rootId)
  if (!child) {
    if (event.type === 'user/message') {
      const text = messageText(event.data)
      const entry = sessionState(state, sessionId)
      recordNotebookMessage('user', text, {
        seq: event.seq,
        time: event.time,
        sourceKind: event.data?.source?.kind,
        enabled: entry.notebookEnabled !== false,
      })
      const sourceKind = event.data?.source?.kind
      if (!text.includes(NOTEBOOK_CHECK_MARK) && (!sourceKind || sourceKind === 'user')) {
        if (isExecutionGrant(text)) {
          entry.authorized = true
          saveState(state)
          log(ctx, `execution authorized by user text: ${sessionId}`)
        } else if (isExecutionRevoke(text)) {
          entry.authorized = false
          saveState(state)
        }
      }
    }
    if (event.type === 'assistant/message') {
      const text = messageText(event.data?.message ?? event.data)
      // Only visible assistant text counts as output for the background check.
      if (text.trim() && !text.includes(NOTEBOOK_CHECK_MARK)) host.sawAssistant.add(sessionId)
      recordNotebookMessage('assistant', text, {
        seq: event.seq,
        time: event.time,
        enabled: sessionState(state, sessionId).notebookEnabled !== false,
      })
      const content = extractNotebookOutput(text)
      if (content !== null && content.trim()) {
        notebookWrite(content)
        log(ctx, `notebook updated from assistant message (${content.length} chars)`)
      }
      if (text.includes('<<<TASK_PLAN')) captureTaskPlan(host, sessionId, text)
      const eventAgent = service(ctx, 'agents')?.get?.(sessionId)
      if (eventAgent && isRootAgent(ctx, eventAgent)) {
        maybeInjectRouteCorrection(ctx, host, sessionId, eventAgent, event, text)
      }
    }
    if (event.type === 'compaction/end') {
      const agent = service(ctx, 'agents')?.get?.(sessionId)
      if (agent) {
        try { writeHandoff(state, ctx, registry, host.dbMap, agent) } catch { /* ignore */ }
      }
    }
    if (event.type === 'turn/end') {
      handleTurnEnd(ctx, state, registry, host, sessionId)
    }
  }
}

function isExecutionGrant(text) {
  if (!text || !/(开始执行|确认执行|执行方案|同意执行|按方案执行|开始实施)/.test(text)) return false
  const index = text.search(/(开始执行|确认执行|执行方案|同意执行|按方案执行|开始实施)/)
  const prefix = text.slice(Math.max(0, index - 8), index)
  return !/(不|别|暂不|先不|取消|停止|不要|无需)/.test(prefix)
}

function isExecutionRevoke(text) {
  return typeof text === 'string' && /(取消执行|停止执行|先别执行|暂不执行|不要执行)/.test(text)
}

function handleTurnEnd(ctx, state, registry, host, sessionId) {
  const entry = sessionState(state, sessionId)
  const hadAssistant = host.sawAssistant.delete(sessionId)
  if (!hadAssistant) return
  if (!entry.consultantMode) return
  const agent = service(ctx, 'agents')?.get?.(sessionId)
  if (!agent || !isRootAgent(ctx, agent)) return
  entry.turns = Number(entry.turns || 0) + 1
  saveState(state)
  // Background notebook check: a hidden, independent LLM call. It never
  // appends messages, never steers/follows up, and never touches the visible
  // conversation; only notebook.md / notebook.json can change.
  if (entry.notebookEnabled !== false) {
    scheduleNotebookCheck(ctx, state, registry, host, sessionId, host.notebookCheckDebounceMs)
  }
  if (entry.turns % 10 === 0) {
    try { writeHandoff(state, ctx, registry, host.dbMap, agent) } catch { /* ignore */ }
  }
}

function sessionIsChild(sessionId, registry, host, ctx) {
  if (host.childToRoot.has(sessionId)) return true
  if (registry.children[sessionId]) return true
  const agent = service(ctx, 'agents')?.get?.(sessionId)
  if (agent) return !isRootAgent(ctx, agent)
  return false
}

/**
 * Resolve a session (root or child) to its root session id. Only mappings and
 * live agent objects already known to this host are consulted; no cross-root
 * or cross-workspace listing is performed.
 */
async function resolveRootSession(ctx, registry, host, sessionId) {
  if (!sessionId) return ''
  const mapped = host.childToRoot.get(sessionId) || registry.children?.[sessionId]?.root
  if (mapped) return mapped
  const agent = service(ctx, 'agents')?.get?.(sessionId)
  if (agent) {
    if (isRootAgent(ctx, agent)) return agent.id
    try {
      const root = service(ctx, 'subagents')?.rootOf?.(agent)
      if (root && typeof root === 'string') return root
      if (root?.id) return root.id
    } catch {
      /* ignore */
    }
  }
  if (registry.roots?.[sessionId]) return sessionId
  if (sessionIsChild(sessionId, registry, host, ctx)) return ''
  return sessionId
}

function readDbIfExists(host, rootId) {
  try {
    const file = join(contextDir(), safeKey(rootId), 'index.db')
    if (!existsSync(file)) return null
    const db = host.dbMap.get(rootId) || openDb(rootId)
    host.dbMap.set(rootId, db)
    return db
  } catch {
    return null
  }
}

function clipSummaryText(text) {
  const value = String(text || '').trim()
  return value.length > 4000 ? `${value.slice(0, 4000)}…` : value
}

async function collectSubagents(ctx, registry, host, rootId) {
  const map = new Map()
  const touch = (id) => {
    if (!id) return null
    let item = map.get(id)
    if (!item) {
      item = {
        id,
        name: id,
        state: 'completed',
        summary: '',
        parentSessionId: rootId,
        startedAt: '',
        endedAt: '',
      }
      map.set(id, item)
    }
    return item
  }
  // 1) Live / catalog descendants (root-scoped only).
  try {
    const list = await service(ctx, 'subagents')?.listDescendants?.(rootId)
    for (const raw of Array.isArray(list) ? list : []) {
      if (!raw || raw.kind === 'diagnostic' || !raw.id) continue
      const item = touch(raw.id)
      item.name = raw.name || raw.path || raw.label || item.name
      item.parentSessionId = raw.parentId || item.parentSessionId
      const reg = registry.children?.[raw.id]
      if (raw.activity === 'running') item.state = 'running'
      else if (reg?.state) item.state = reg.state === 'running' ? 'completed' : reg.state
      else item.state = 'completed'
    }
  } catch (error) {
    log(ctx, `listDescendants failed: ${error?.message || error}`)
  }
  // 2) Registry entries persisted for this root (includes ended children).
  for (const [id, entry] of Object.entries(registry.children || {})) {
    if (!entry || entry.root !== rootId) continue
    const item = touch(id)
    item.name = host.childNames.get(id) || entry.name || entry.label || item.name
    item.parentSessionId = entry.parent || item.parentSessionId
    if (item.state !== 'running') item.state = entry.state || item.state
    item.startedAt = entry.startedAt || item.startedAt
    item.endedAt = entry.endedAt || item.endedAt
  }
  // 3) The root's own SQLite archive (children + summaries only).
  const db = readDbIfExists(host, rootId)
  if (db) {
    try {
      const rows = db.prepare('SELECT child_session_id, parent_session_id, name, state FROM children WHERE root_session_id = ?').all(rootId)
      for (const row of rows) {
        if (!row?.child_session_id) continue
        const item = touch(row.child_session_id)
        if (row.name && item.name === item.id) item.name = row.name
        if (row.parent_session_id) item.parentSessionId = row.parent_session_id
        if (row.state && item.state !== 'running') item.state = row.state
      }
    } catch {
      /* ignore */
    }
    for (const item of map.values()) {
      try {
        const row = db.prepare('SELECT text FROM summaries WHERE child_session_id = ?').get(item.id)
        if (row?.text) item.summary = clipSummaryText(row.text)
      } catch {
        /* ignore */
      }
    }
  }
  // Live detail: available tools/capabilities, current status and progress.
  for (const item of map.values()) {
    const agent = service(ctx, 'agents')?.get?.(item.id)
    if (!agent) continue
    try {
      const tools = visibleToolsFor(ctx, agent)
      const canDelegate = tools.includes('subagent') || tools.includes('subagent_fork')
      item.tools = tools
      item.capabilities = {
        tools,
        canDelegate,
        leafOnly: !canDelegate,
        canWrite: tools.some(name => ['write', 'edit', 'apply_patch', 'bash', 'run_code'].includes(name)),
      }
      item.status = typeof agent.status === 'string' ? agent.status : item.state
      const events = agent.session?.snapshotEvents?.() || []
      let lastTool = ''
      let lastAssistant = ''
      for (let i = events.length - 1; i >= 0 && (!lastTool || !lastAssistant); i--) {
        const event = events[i]
        if (!lastAssistant && event?.type === 'assistant/message') {
          const text = messageText(event.data?.message ?? event.data).trim()
          if (text) lastAssistant = text.slice(0, 300)
        }
        if (!lastTool && event?.type === 'tool/call') {
          lastTool = String(event.data?.name || '')
        }
      }
      item.progress = {
        state: item.status || item.state,
        lastTool,
        lastAssistant,
      }
    } catch {
      /* details are best-effort */
    }
  }
  return [...map.values()].sort((a, b) => {
    const byTime = String(b.startedAt || '').localeCompare(String(a.startedAt || ''))
    return byTime !== 0 ? byTime : String(a.id).localeCompare(String(b.id))
  })
}

// ----------------------------------------------------------------------
// End-of-conversation wrapup: notebook check first, then subagent audit.
// The inspection is read-only; deletion only runs after an explicit user
// confirmation and only for the candidate ids recorded by that inspection.
// ----------------------------------------------------------------------

const WRAPUP_QUESTION = '是否删除子代理？请选择要删除哪些子代理。'
const WRAPUP_NO_SUBAGENTS = '当前无子代理，无需删除'
const WRAPUP_OUTPUT_FORMAT = [
  '【收尾检查】',
  '1. 记事本访问：成功/失败，说明：……',
  '2. 子代理检查：共 X 个；可删除候选：……；必须保留：……',
  '3. 是否删除询问：已询问/无需询问；问题：是否删除子代理？请选择要删除哪些子代理。',
  '4. 模型选择：建议删除……；建议保留……；理由：……',
  '5. 删除结果：已删除……；未删除/待确认……；失败原因：……',
  '6. 结论：本次收尾检查已完成。',
].join('\n')

function wrapupNotebookCheck(state, rootId) {
  let enabled = true
  try {
    enabled = sessionState(state, rootId).notebookEnabled !== false
  } catch {
    enabled = true
  }
  try {
    const path = notebookPath()
    const exists = existsSync(path)
    const content = readFileSync(path, 'utf8')
    return { available: true, error: null, chars: content.length, exists, enabled }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // A notebook that was never created is accessible, just empty.
      return { available: true, error: null, chars: 0, exists: false, enabled }
    }
    return {
      available: false,
      error: String(error?.message || error || 'unknown notebook read error'),
      chars: 0,
      exists: false,
      enabled,
    }
  }
}

function wrapupLastUsed(...times) {
  let best = ''
  let bestMs = -Infinity
  for (const raw of times) {
    if (raw === undefined || raw === null || raw === '') continue
    const text = timeText(raw)
    const ms = Date.parse(text)
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms
      best = text
    }
  }
  return best
}

function wrapupRecentRootTexts(ctx, rootId) {
  const out = []
  try {
    const rootAgent = service(ctx, 'agents')?.get?.(rootId)
    const events = rootAgent?.session?.snapshotEvents?.() || []
    for (const event of events) {
      if (!event) continue
      if (event.type === 'user/message' || event.type === 'assistant/message') {
        const text = event.type === 'user/message'
          ? messageText(event.data)
          : messageText(event.data?.message ?? event.data)
        if (text.trim()) out.push(text)
      } else if (event.type === 'tool/call') {
        const name = String(event.data?.name || '')
        if (/(subagent|send_message|list_agents|consultant_subagent_info)/.test(name)) {
          const raw = event.data?.arguments
          out.push(typeof raw === 'string' ? raw : JSON.stringify(raw || {}))
        }
      }
    }
  } catch {
    /* reference detection is conservative and best-effort */
  }
  // Only recent messages/tool calls count as "still referenced".
  return out.slice(-20)
}

async function collectWrapupSubagents(ctx, registry, host, rootId, deletedIds) {
  const deleted = new Set(Array.isArray(deletedIds) ? deletedIds : [])
  const items = await collectSubagents(ctx, registry, host, rootId)
  const dbStates = new Map()
  const db = readDbIfExists(host, rootId)
  if (db) {
    try {
      const rows = db.prepare('SELECT child_session_id, state FROM children WHERE root_session_id = ?').all(rootId)
      for (const row of rows) {
        if (row?.child_session_id) dbStates.set(row.child_session_id, row.state || '')
      }
    } catch {
      /* ignore */
    }
  }
  const recentTexts = wrapupRecentRootTexts(ctx, rootId)
  const out = []
  for (const item of items) {
    if (!item?.id || item.id === rootId || deleted.has(item.id)) continue
    const entry = registry.children?.[item.id]
    const live = service(ctx, 'agents')?.get?.(item.id)
    const liveStatus = typeof live?.status === 'string' ? live.status : ''
    const entryState = entry?.state || ''
    const dbState = dbStates.get(item.id) || ''
    let knownState = 'unknown'
    if (liveStatus === 'running' || entryState === 'running' || dbState === 'running' || item.state === 'running') {
      knownState = 'running'
    } else if (entryState === 'completed' || dbState === 'completed' || item.endedAt) {
      knownState = 'completed'
    } else if (liveStatus === 'idle') {
      knownState = 'idle'
    }
    const completed = knownState === 'completed' && liveStatus !== 'running'
    const names = [item.id, item.name, entry?.name, entry?.label]
      .filter(value => typeof value === 'string' && value && value !== rootId)
    let referenced = false
    let referenceBasis = ''
    if (knownState === 'running' || liveStatus === 'running') {
      referenced = true
      referenceBasis = '子代理正在运行'
    } else {
      for (const text of recentTexts) {
        const hit = names.find(name => text.includes(name))
        if (hit) {
          referenced = true
          referenceBasis = `最近主会话消息或调用中出现“${hit}”`
          break
        }
      }
    }
    const deletable = completed && !referenced
    let reason
    if (knownState === 'running' || liveStatus === 'running') {
      reason = '正在运行，必须保留'
    } else if (!completed) {
      reason = knownState === 'idle'
        ? '仍为活跃/闲置会话，状态非明确完成，保守保留'
        : '状态不明，必须保留'
    } else if (referenced) {
      reason = `仍被引用（${referenceBasis}），必须保留`
    } else {
      reason = '已完成、未被最近主会话引用且不在运行，可安全清理'
    }
    let liveLastTime = ''
    if (live) {
      try {
        const events = live.session?.snapshotEvents?.() || []
        for (let i = events.length - 1; i >= 0; i--) {
          const t = timeText(events[i]?.time)
          if (t) { liveLastTime = t; break }
        }
      } catch {
        /* ignore */
      }
    }
    const purpose = entry?.purpose
      || entry?.label
      || (item.summary ? clipSummaryText(item.summary).slice(0, 200) : '')
      || '（未记录用途）'
    const status = (knownState === 'running' || liveStatus === 'running')
      ? 'running'
      : (knownState === 'completed' ? 'completed' : (liveStatus || knownState))
    out.push({
      id: item.id,
      name: item.name || entry?.name || item.id,
      purpose,
      status,
      lastUsedAt: wrapupLastUsed(entry?.lastUsedAt, entry?.endedAt, entry?.startedAt, item.endedAt, item.startedAt, liveLastTime),
      referenced,
      referenceBasis,
      completed,
      deletable,
      state: knownState,
      reason,
    })
  }
  return out
}

function wrapupDefaultSelection(items) {
  const candidates = items.filter(item => item.deletable)
  const keep = items.filter(item => !item.deletable)
  const uncertain = items.filter(item => item.state === 'unknown' || item.state === 'idle')
  return {
    suggestedDelete: candidates.map(item => item.id),
    suggestedKeep: keep.map(item => item.id),
    reason: candidates.length
      ? `已完成且未被最近主会话引用、不在运行的子代理共 ${candidates.length} 个，可列为可删除候选；其余 ${keep.length} 个因运行中/未完成/被引用/状态不明必须保留。`
      : '当前没有同时满足“已完成、未引用、不在运行”的子代理，建议全部保留。',
    uncertain: uncertain.map(item => item.id),
    note: '这是默认建议，主AI需给出选择/保留理由；不确定则不删除，并等待用户确认后才能删除。',
  }
}

async function wrapupInspect(ctx, state, registry, host, rootId) {
  const checkOrder = []
  // 1) Notebook first. Never reorder this ahead of the subagent scan.
  const notebook = wrapupNotebookCheck(state, rootId)
  checkOrder.push('notebook_read')
  // 2) Then the current subagents of this root.
  const entry = sessionState(state, rootId)
  const ledger = Array.isArray(entry.wrapup?.deletedIds) ? entry.wrapup.deletedIds : []
  let items = []
  let subagentError = null
  try {
    items = await collectWrapupSubagents(ctx, registry, host, rootId, ledger)
  } catch (error) {
    subagentError = String(error?.message || error)
  }
  checkOrder.push('subagent_check')
  const candidates = items.filter(item => item.deletable)
  const keep = items.filter(item => !item.deletable)
  const noSubagents = !subagentError && items.length === 0
  const question = WRAPUP_QUESTION
  const modelSelection = wrapupDefaultSelection(items)
  let token = null
  let pending = null
  if (candidates.length > 0) {
    token = randomUUID()
    const record = {
      token,
      candidateIds: candidates.map(item => item.id),
      createdAt: nowIso(),
      status: 'pending',
      deletedIds: [...ledger],
    }
    entry.wrapup = record
    saveState(state)
    let persisted = false
    try {
      persisted = readJsonSafe(statePath(), null)?.sessions?.[rootId]?.wrapup?.token === token
    } catch {
      persisted = false
    }
    pending = { ...record, persisted }
  } else if (entry.wrapup && entry.wrapup.status === 'pending') {
    // A fresh inspection with no candidates supersedes an older pending token.
    entry.wrapup = {
      ...entry.wrapup,
      status: 'stale',
      staleAt: nowIso(),
    }
    saveState(state)
  }
  return {
    ok: true,
    action: 'inspect',
    rootId,
    checkOrder,
    notebook,
    subagentCheck: {
      ok: !subagentError,
      error: subagentError,
      count: items.length,
    },
    subagents: items,
    candidates,
    keep,
    candidateIds: candidates.map(item => item.id),
    keepIds: keep.map(item => item.id),
    total: items.length,
    noSubagents,
    noSubagentsMessage: noSubagents ? WRAPUP_NO_SUBAGENTS : '',
    question,
    token,
    pending,
    modelSelection,
    outputFormat: WRAPUP_OUTPUT_FORMAT,
    note: subagentError
      ? `子代理检查失败：${subagentError}`
      : (noSubagents
          ? WRAPUP_NO_SUBAGENTS
          : (candidates.length
              ? '请向用户询问是否删除候选子代理；用户确认前不执行任何删除。'
              : '当前没有可删除候选，全部保留；无需执行删除。')),
  }
}

async function wrapupArchiveSession(ctx, sessionId) {
  const workspaceRegistry = service(ctx, 'workspaceRegistry')
  if (!workspaceRegistry || typeof workspaceRegistry.archiveSession !== 'function') {
    return { archived: false, archiveError: '', note: '引擎未提供 workspaceRegistry.archiveSession，未归档会话' }
  }
  try {
    await workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
    return { archived: true, archiveError: '', note: '' }
  } catch (error) {
    return { archived: false, archiveError: String(error?.message || error || 'archiveSession failed'), note: '' }
  }
}

async function wrapupDelete(ctx, state, registry, host, rootId, args) {
  const entry = sessionState(state, rootId)
  const pending = entry.wrapup && typeof entry.wrapup === 'object' ? entry.wrapup : null
  const base = {
    ok: false,
    action: 'delete',
    rootId,
    status: 'rejected',
    deleted: [],
    alreadyDeleted: [],
    kept: [],
    pending: [],
    failed: [],
    notes: [],
  }
  if (!pending || !pending.token) {
    return { ...base, reason: '没有待确认的收尾检查；请先调用 consultant_wrapup({action:"inspect"})。' }
  }
  const token = typeof args?.token === 'string' ? args.token : ''
  if (token !== pending.token) {
    return {
      ...base,
      pending: (pending.candidateIds || []).map(id => ({ id, status: '待确认' })),
      reason: 'token 不匹配或已失效；未执行任何删除。请重新调用 inspect。',
    }
  }
  if (pending.status !== 'pending' && pending.status !== 'completed') {
    return {
      ...base,
      status: 'rejected',
      reason: `token 已失效（状态：${pending.status || 'unknown'}）；未执行任何删除。请重新调用 inspect。`,
    }
  }
  if (args?.confirmed !== true) {
    return {
      ...base,
      status: 'pending',
      token: pending.token,
      pending: (pending.candidateIds || []).map(id => ({ id, status: '待确认', reason: '用户尚未确认，未执行删除' })),
      reason: '待确认：用户尚未确认，未执行任何删除。',
    }
  }
  const rawIds = args?.ids
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    return {
      ...base,
      status: 'pending',
      token: pending.token,
      pending: (pending.candidateIds || []).map(id => ({ id, status: '待确认', reason: '未选择要删除的子代理' })),
      reason: '未选择任何子代理，未执行删除。',
    }
  }
  const ids = [...new Set(rawIds.map(value => (typeof value === 'string' ? value.trim() : value)))]
  if (ids.some(id => typeof id !== 'string' || !id) || ids.length !== rawIds.length) {
    return { ...base, reason: 'ids 必须是去重后的非空字符串数组；未执行删除。' }
  }
  const deletedBefore = Array.isArray(pending.deletedIds) ? pending.deletedIds : []
  const candidateIds = Array.isArray(pending.candidateIds) ? pending.candidateIds : []
  const allowed = new Set([...candidateIds, ...deletedBefore])
  const unknownIds = ids.filter(id => !allowed.has(id))
  if (unknownIds.length > 0) {
    return {
      ...base,
      reason: `拒绝：以下 id 不在本 token 的待确认候选集合内（子集校验失败）: ${unknownIds.join(', ')}；未执行任何删除。`,
    }
  }
  // Idempotent: a repeated delete for already-deleted ids changes nothing.
  if (ids.every(id => deletedBefore.includes(id))) {
    return {
      ...base,
      ok: true,
      status: pending.status === 'completed' ? 'completed' : 'pending',
      token: pending.token,
      alreadyDeleted: ids.map(id => ({ id, reason: '此前已删除（幂等返回 alreadyDeleted）' })),
      pending: candidateIds.filter(id => !deletedBefore.includes(id)).map(id => ({ id, status: '待确认' })),
      reason: '所请求的子代理均已处于删除状态，无需重复删除。',
    }
  }
  let items
  try {
    items = await collectWrapupSubagents(ctx, registry, host, rootId, deletedBefore)
  } catch (error) {
    return { ...base, status: 'failed', reason: `子代理状态检查失败，未执行删除：${error?.message || error}` }
  }
  const byId = new Map(items.map(item => [item.id, item]))
  const ledgers = [...deletedBefore]
  let registryChanged = false
  for (const id of ids) {
    if (ledgers.includes(id)) {
      base.alreadyDeleted.push({ id, reason: '此前已删除（幂等返回 alreadyDeleted）' })
      continue
    }
    const item = byId.get(id)
    if (!item) {
      if (registry.children?.[id]) {
        base.failed.push({ id, reason: '该子代理不在当前根会话的子代理集合中，未删除' })
      } else {
        // The registry no longer tracks it (already removed/expired): report
        // idempotent state instead of claiming a new deletion.
        ledgers.push(id)
        base.alreadyDeleted.push({ id, reason: '注册表中已不存在（视为已删除）' })
      }
      continue
    }
    if (!item.deletable) {
      base.failed.push({ id, name: item.name, reason: item.reason })
      continue
    }
    let registryRemoved = false
    if (registry.children?.[id]) {
      delete registry.children[id]
      registryChanged = true
      registryRemoved = true
    }
    host.childToRoot.delete(id)
    host.childNames.delete(id)
    try {
      // Explicit user-confirmed deletion: drop the pool entry so an archived
      // session can never be selected for reuse.
      const pool = loadAgentPool(registry)
      let poolChanged = false
      if (pool.agents[id]) {
        delete pool.agents[id]
        poolChanged = true
      }
      for (const [poolId, poolEntry] of Object.entries(pool.agents)) {
        if (poolEntry.session_id === id) {
          delete pool.agents[poolId]
          poolChanged = true
        }
      }
      if (poolChanged) saveAgentPool(pool)
    } catch {
      /* pool bookkeeping is best-effort */
    }
    try {
      const db = readDbIfExists(host, rootId)
      if (db) db.prepare('UPDATE children SET state = ? WHERE child_session_id = ?').run('deleted', id)
    } catch {
      /* archive bookkeeping is best-effort */
    }
    const archive = await wrapupArchiveSession(ctx, id)
    if (!archive.archived && archive.note) base.notes.push({ id, note: archive.note })
    const record = {
      id,
      name: item.name,
      registryRemoved,
      archived: archive.archived,
      archiveError: archive.archiveError,
    }
    if (archive.archiveError) record.note = `归档失败：${archive.archiveError}`
    base.deleted.push(record)
    ledgers.push(id)
  }
  if (registryChanged) saveRegistry(registry)
  const ledgerSet = new Set(ledgers)
  const remaining = candidateIds.filter(id => !ledgerSet.has(id))
  entry.wrapup = {
    token: pending.token,
    candidateIds: remaining,
    createdAt: pending.createdAt || nowIso(),
    status: remaining.length > 0 ? 'pending' : 'completed',
    deletedIds: ledgers,
    updatedAt: nowIso(),
  }
  saveState(state)
  base.ok = true
  base.status = entry.wrapup.status
  base.token = pending.token
  base.pending = remaining.map(id => ({ id, status: '待确认', reason: '用户未选择或此前未确认，保持待确认' }))
  base.kept = base.failed.map(item => ({ id: item.id, name: item.name, reason: item.reason }))
  base.reason = base.deleted.length
    ? `已删除 ${base.deleted.length} 个子代理；另有 ${base.alreadyDeleted.length} 个已删除（幂等），${base.pending.length} 个待确认，${base.failed.length} 个失败。`
    : (base.alreadyDeleted.length
        ? '没有新增删除；请求的子代理此前已删除。'
        : `没有删除任何子代理；${base.failed.length} 个失败，${base.pending.length} 个待确认。`)
  return base
}

async function runWrapup(ctx, state, registry, host, args, exec) {
  const agent = exec?.agent
  if (!agent) {
    return { ok: false, action: String(args?.action || ''), error: '无法定位当前会话（缺少 exec.agent）。' }
  }
  const rootId = host.childToRoot.get(agent.id) || agent.id
  if (!rootId) {
    return { ok: false, action: String(args?.action || ''), error: '无法定位当前根会话。' }
  }
  const action = String(args?.action || '')
  if (action === 'inspect') return wrapupInspect(ctx, state, registry, host, rootId)
  if (action === 'delete') return wrapupDelete(ctx, state, registry, host, rootId, args)
  return { ok: false, action, error: 'action 必须是 inspect 或 delete。' }
}

function timeText(time) {
  if (typeof time === 'string') return time
  if (typeof time === 'number') {
    try {
      return new Date(time).toISOString()
    } catch {
      return ''
    }
  }
  return ''
}

function transcriptMessagesFromEvents(events) {
  const out = []
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || (event.type !== 'user/message' && event.type !== 'assistant/message')) continue
    const text = (event.type === 'user/message'
      ? messageText(event.data)
      : messageText(event.data?.message ?? event.data)).trim()
    if (!text) continue
    const seq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : 0
    out.push({
      seq,
      role: event.type === 'user/message' ? 'main' : 'sub',
      label: event.type === 'user/message' ? '主AI' : '子Agent',
      text: text.slice(0, 2000),
      time: timeText(event.time),
    })
  }
  return out
}

async function readTranscriptMessages(ctx, host, rootId, childId, limit) {
  let messages = []
  const db = readDbIfExists(host, rootId)
  if (db) {
    try {
      const rows = db
        .prepare(`SELECT seq, type, time, json FROM raw_events
                  WHERE session_id = ? AND type IN ('user/message', 'assistant/message')
                  ORDER BY seq ASC`)
        .all(childId)
      for (const row of rows) {
        let event
        try {
          event = JSON.parse(row.json)
        } catch {
          event = {}
        }
        if (!event || typeof event !== 'object') event = {}
        messages.push(...transcriptMessagesFromEvents([{
          ...event,
          type: row.type,
          seq: row.seq,
          time: event.time ?? row.time,
        }]))
      }
    } catch (error) {
      log(ctx, `transcript archive read failed: ${error?.message || error}`)
    }
  }
  // Fallback for a child that has not been archived yet.
  if (messages.length === 0) {
    let events = []
    try {
      const agent = service(ctx, 'agents')?.get?.(childId)
      events = agent?.session?.snapshotEvents?.() || []
    } catch {
      events = []
    }
    if (!Array.isArray(events) || events.length === 0) {
      try {
        const snap = await service(ctx, 'sessionQuery')?.readSession?.(childId)
        events = snap?.events || snap?.log?.events || (Array.isArray(snap) ? snap : [])
      } catch {
        events = []
      }
    }
    messages = transcriptMessagesFromEvents(events)
  }
  messages.sort((a, b) => a.seq - b.seq)
  return messages.slice(-limit)
}

async function childBelongsToRoot(ctx, registry, host, rootId, childId) {
  if (!childId || childId === rootId) return false
  if (registry.children?.[childId]?.root === rootId) return true
  if (host.childToRoot.get(childId) === rootId) return true
  const db = readDbIfExists(host, rootId)
  if (db) {
    try {
      const row = db.prepare('SELECT root_session_id FROM children WHERE child_session_id = ?').get(childId)
      if (row?.root_session_id === rootId) return true
    } catch {
      /* ignore */
    }
  }
  try {
    const list = await service(ctx, 'subagents')?.listDescendants?.(rootId)
    if (Array.isArray(list) && list.some(item => item?.id === childId)) return true
  } catch {
    /* ignore */
  }
  try {
    const agent = service(ctx, 'agents')?.get?.(childId)
    if (agent) {
      const root = service(ctx, 'subagents')?.rootOf?.(agent)
      if (root && root !== agent && root.id === rootId) return true
    }
  } catch {
    /* ignore */
  }
  return false
}

function wrapRouting(ctx, state, host) {
  try {
    const controller = service(ctx, 'sessionController')
    if (controller && typeof controller.prompt === 'function' && !controller.__dshConsultantWrapped) {
      const original = controller.prompt
      controller.prompt = async function wrappedPrompt(request, signal) {
        let child = sessionIsChild(request?.sessionId, loadRegistry(), host, ctx)
        if (!child) {
          try {
            const snap = await service(ctx, 'sessionQuery')?.readSession?.(request.sessionId)
            const events = snap?.events || snap?.log?.events || []
            child = Array.isArray(events) && events.some(event => event?.type === 'subagent/descriptor')
          } catch {
            /* not found / query unsupported */
          }
        }
        if (child) throw new Error('子Agent不接受用户消息；请回到主AI会话，由主AI转译并指挥子Agent。')
        return original.call(this, request, signal)
      }
      controller.__dshConsultantWrapped = true
      controller.__dshConsultantRestore = () => {
        controller.prompt = original
        controller.__dshConsultantWrapped = false
      }
      ctx.__dshConsultantRoutingRestore = () => {
        try { controller.__dshConsultantRestore?.() } catch { /* ignore */ }
        try {
          const subagents = service(ctx, 'subagents')
          if (subagents?.__dshConsultantPromptRestore) subagents.__dshConsultantPromptRestore()
        } catch { /* ignore */ }
      }
    }
    const subagents = service(ctx, 'subagents')
    if (subagents && typeof subagents.prompt === 'function' && !subagents.__dshConsultantPromptWrapped) {
      const original = subagents.prompt
      subagents.prompt = async function wrappedSubagentPrompt() {
        throw new Error('子Agent不接受用户消息；请回到主AI会话，由主AI转译并指挥子Agent。')
      }
      subagents.__dshConsultantPromptWrapped = true
      subagents.__dshConsultantPromptRestore = () => {
        subagents.prompt = original
        subagents.__dshConsultantPromptWrapped = false
      }
      const prevRestore = ctx.__dshConsultantRoutingRestore
      ctx.__dshConsultantRoutingRestore = () => {
        try { prevRestore?.() } catch { /* ignore */ }
        try { subagents.__dshConsultantPromptRestore?.() } catch { /* ignore */ }
      }
    }
  } catch (error) {
    log(ctx, `routing wrap failed: ${error?.message || error}`)
  }
}

// ----------------------------------------------------------------------
// HTTP route handler
// ----------------------------------------------------------------------

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('请求体太大')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}

function makeRouteHandler(ctx, state, registry, host) {
  return async (req, res) => {
    if (host.disposed) {
      sendJson(res, 503, { ok: false, message: '插件已关闭' })
      return
    }
    let url
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { ok: false, message: '请求地址解析失败' })
      return
    }
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase()
    if (site && site !== 'same-origin' && site !== 'none') {
      sendJson(res, 403, { ok: false, message: '只接受同源请求' })
      return
    }
    const path = url.pathname.startsWith(ROUTE_PREFIX) ? url.pathname.slice(ROUTE_PREFIX.length) || '/' : url.pathname
    try {
      if (path === '/state' && req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || ''
        sendJson(res, 200, await stateResponse(ctx, state, registry, host, sessionId))
        return
      }
      if (path === '/settings' && req.method === 'POST') {
        if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
          sendJson(res, 415, { ok: false, message: '只收 application/json' })
          return
        }
        const body = await readBody(req)
        const result = await updateSettings(ctx, state, registry, host, body)
        sendJson(res, result.ok ? 200 : 400, result)
        return
      }
      if (path === '/authorize' && req.method === 'POST') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase()
        if (!contentType.startsWith('application/json')) {
          sendJson(res, 415, { ok: false, message: '只收 application/json' })
          return
        }
        const body = await readBody(req)
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        if (!sessionId) {
          sendJson(res, 400, { ok: false, message: '缺 sessionId' })
          return
        }
        const entry = sessionState(state, sessionId)
        entry.authorized = body.authorized === true
        saveState(state)
        sendJson(res, 200, { ok: true, sessionId, authorized: entry.authorized })
        return
      }
      if (path === '/notebook' && req.method === 'GET') {
        const content = notebookRead()
        let structured = null
        try { structured = loadStructured() } catch { structured = null }
        sendJson(res, 200, {
          ok: true,
          content,
          chars: content.length,
          updatedAt: fileMtime(notebookPath()),
          kind: structured?.kind || 'general',
        })
        return
      }
      if (path === '/notebook/pages' && req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || ''
        let enabled = state.defaults.notebookEnabled !== false
        if (sessionId) {
          try { enabled = sessionState(state, sessionId).notebookEnabled !== false } catch { enabled = state.defaults.notebookEnabled !== false }
        }
        if (!enabled) {
          sendJson(res, 200, {
            ok: true,
            enabled: false,
            kind: 'general',
            kindTitle: '通用',
            pages: [{
              index: 1,
              sectionId: 'disabled',
              title: '记事本已关闭',
              summary: '记事本已关闭（可在顾问面板或网页端开启）。',
              entries: [],
              continued: false,
            }],
            totalPages: 1,
            updatedAt: fileMtime(notebookPath()),
            note: '记事本已关闭（可在顾问面板或网页端开启）。',
          })
          return
        }
        let structured
        try {
          structured = loadStructured()
        } catch (error) {
          sendJson(res, 500, { ok: false, message: `记事本读取失败：${error?.message || error}` })
          return
        }
        const data = fitNotebookPagesBudget(buildNotebookPages(structured))
        sendJson(res, 200, { ok: true, enabled: true, ...data })
        return
      }
      if (path === '/notebook' && req.method === 'POST') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase()
        if (!contentType.startsWith('application/json')) {
          sendJson(res, 415, { ok: false, message: '只收 application/json' })
          return
        }
        const body = await readBody(req)
        const content = typeof body.content === 'string' ? body.content : ''
        if (!content.trim()) {
          sendJson(res, 400, { ok: false, message: '记事本内容为空，未覆盖' })
          return
        }
        notebookWrite(content)
        sendJson(res, 200, { ok: true, chars: content.length })
        return
      }
      if (path === '/subagents' && req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || ''
        if (!sessionId) {
          sendJson(res, 400, { ok: false, message: '缺 sessionId' })
          return
        }
        const rootId = await resolveRootSession(ctx, registry, host, sessionId)
        if (!rootId) {
          sendJson(res, 404, { ok: false, message: '无法定位该会话所属的根会话' })
          return
        }
        const subagents = await collectSubagents(ctx, registry, host, rootId)
        sendJson(res, 200, { ok: true, rootId, subagents })
        return
      }
      if (path === '/transcript' && req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || ''
        if (!sessionId) {
          sendJson(res, 400, { ok: false, message: '缺 sessionId' })
          return
        }
        const rawLimit = Number(url.searchParams.get('limit'))
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 80
        const rootId = await resolveRootSession(ctx, registry, host, sessionId)
        if (!rootId) {
          sendJson(res, 404, { ok: false, message: '无法定位该会话所属的根会话' })
          return
        }
        if (rootId === sessionId) {
          sendJson(res, 400, { ok: false, message: '请指定子Agent会话；主AI对话不在此接口返回' })
          return
        }
        if (!(await childBelongsToRoot(ctx, registry, host, rootId, sessionId))) {
          sendJson(res, 403, { ok: false, message: '该会话不属于当前根会话' })
          return
        }
        const messages = await readTranscriptMessages(ctx, host, rootId, sessionId, limit)
        sendJson(res, 200, { ok: true, rootId, sessionId, messages })
        return
      }
      if (path === '/context/search' && req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || ''
        const query = url.searchParams.get('q') || ''
        const agent = service(ctx, 'agents')?.get?.(sessionId)
        const rootId = host.childToRoot.get(sessionId) || (agent ? (host.childToRoot.get(agent.id) || agent.id) : sessionId)
        const rows = searchContext(host.dbMap, rootId, query, Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 8, 30)))
        sendJson(res, 200, { ok: true, rootId, results: rows })
        return
      }
      sendJson(res, 404, { ok: false, message: '没有这个接口' })
    } catch (error) {
      sendJson(res, 400, { ok: false, message: error?.message || String(error) })
    }
  }
}

function fileMtime(path) {
  try {
    return new Date(statSync(path).mtimeMs).toISOString()
  } catch {
    return ''
  }
}

async function stateResponse(ctx, state, registry, host, sessionId) {
  const isChild = sessionId ? sessionIsChild(sessionId, registry, host, ctx) : false
  const entry = sessionId ? sessionState(state, sessionId) : null
  const agent = sessionId ? service(ctx, 'agents')?.get?.(sessionId) : null
  const current = agent?.model?.current?.()
  const options = await effortOptionsForAgent(ctx, isChild ? null : agent)
  const rootTools = !isChild && agent ? visibleToolsFor(ctx, agent) : []
  return {
    ok: true,
    sessionId,
    isChild,
    consultantMode: entry?.consultantMode ?? state.defaults.consultantMode,
    authorized: entry?.authorized ?? false,
    notebookAutoCheck: entry?.notebookAutoCheck ?? state.defaults.notebookAutoCheck,
    notebookEnabled: entry?.notebookEnabled ?? state.defaults.notebookEnabled !== false,
    mainEffort: entry?.mainEffort ?? state.defaults.mainEffort,
    subEffort: entry?.subEffort ?? state.defaults.subEffort,
    effectiveMainEffort: current?.reasoningEffort || null,
    effortOptions: options,
    notebookChars: notebookRead().length,
    notebookKind: (() => {
      try { return loadStructured().kind } catch { return 'general' }
    })(),
    childCount: Object.values(registry.children || {}).filter(item => item?.root === sessionId).length,
    rootTools,
  }
}

function visibleToolsFor(ctx, agent) {
  try {
    const tools = service(ctx, 'tools')
    if (!tools || typeof tools.getAll !== 'function') return []
    const list = tools.getAll(agent)
    return (Array.isArray(list) ? list : []).map(def => def?.name).filter(Boolean)
  } catch {
    return []
  }
}

async function updateSettings(ctx, state, registry, host, body) {
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  if (!sessionId) return { ok: false, message: '缺 sessionId' }
  const entry = sessionState(state, sessionId)
  const isChild = sessionIsChild(sessionId, registry, host, ctx)
  if (isChild) return { ok: false, message: '子Agent会话不提供顾问/思考强度设置' }
  const result = { ok: true }
  if (typeof body.consultantMode === 'boolean') {
    entry.consultantMode = body.consultantMode
    if (!body.consultantMode) entry.authorized = false
  }
  // notebookAutoCheck is retired: accepted for compatibility but never triggers a check.
  if (typeof body.notebookAutoCheck === 'boolean') entry.notebookAutoCheck = false
  if (typeof body.notebookEnabled === 'boolean') entry.notebookEnabled = body.notebookEnabled
  if (typeof body.mainEffort === 'string') {
    entry.mainEffort = body.mainEffort
    state.defaults.mainEffort = body.mainEffort
    const agent = service(ctx, 'agents')?.get?.(sessionId)
    if (agent && isRootAgent(ctx, agent)) {
      const applied = await applyEffort(ctx, agent, body.mainEffort, () => Boolean(host?.disposed))
      result.mainEffort = applied
    }
  }
  if (typeof body.subEffort === 'string') {
    entry.subEffort = body.subEffort
    state.defaults.subEffort = body.subEffort
    const applied = []
    try {
      const agents = service(ctx, 'agents')?.list?.() || []
      for (const agent of agents) {
        if (agent.id === sessionId) continue
        if (isRootAgent(ctx, agent)) continue
        const root = host.childToRoot.get(agent.id)
        if (root && root !== sessionId) continue
        applied.push({ id: agent.id, result: await applyEffort(ctx, agent, body.subEffort, () => Boolean(host?.disposed)) })
      }
    } catch {
      /* ignore */
    }
    result.subEffort = applied
  }
  saveState(state)
  result.state = await stateResponse(ctx, state, registry, host, sessionId)
  return result
}

export default { name, inject, apply }
