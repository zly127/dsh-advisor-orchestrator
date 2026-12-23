import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-consultant-test-'))
const plugin = await import('../lib/index.js')
const { apply } = plugin

function makeHarness(ids = {}) {
  const rootId = ids.rootId || 'root-1'
  const childId = ids.childId || 'child-1'
  const sections = new Map()
  const toolDefs = new Map()
  let guard = null
  const routes = []
  const agents = new Map()
  const listeners = new Map()
  const restores = []
  let webHandler = null
  const originalSubagentCalls = []
  const sendMessageCalls = []
  let autoNameSeq = 0

  const systemPrompt = {
    section(def) {
      sections.set(def.name, def)
      return () => sections.delete(def.name)
    },
  }

  const tools = {
    register(def) {
      toolDefs.set(def.name, def)
      return () => toolDefs.delete(def.name)
    },
    guard(fn) {
      guard = fn
      return () => { if (guard === fn) guard = null }
    },
    get(name) {
      return toolDefs.get(name)
    },
    getAll(scope) {
      let names = new Set(toolDefs.keys())
      for (const filter of scope?.__toolFilters || []) {
        if (Array.isArray(filter.allow)) names = new Set([...names].filter(name => filter.allow.includes(name)))
        if (Array.isArray(filter.deny)) names = new Set([...names].filter(name => !filter.deny.includes(name)))
      }
      const result = new Map([...names].map(name => [name, toolDefs.get(name)]))
      // Agent-scoped registrations shadow inherited/global tools and are not
      // subject to the scope's inherited-tool restriction.
      const own = scope?.__scopedTools
      if (own) for (const [name, def] of own) result.set(name, def)
      return [...result.values()]
    },
  }
  const CORE_TOOLS = [
    'subagent', 'subagent_fork', 'send_message', 'list_agents', 'ask_user_question',
    'todo_write', 'present', 'skill', 'read', 'glob', 'grep', 'bash', 'write',
    'edit', 'apply_patch', 'workflow', 'ralph', 'run_code', 'web_search', 'job_list',
    'web_fetch',
  ]
  for (const toolName of CORE_TOOLS) toolDefs.set(toolName, { name: toolName })
  toolDefs.set('subagent', {
    name: 'subagent',
    description: 'engine original subagent',
    async execute(args, exec) {
      originalSubagentCalls.push({ args, exec })
      const agentName = typeof args?.name === 'string' && args.name ? args.name : `agent-${++autoNameSeq}`
      return { kind: 'activation', name: agentName }
    },
  })

  const subagents = {
    maxActiveSubagents: 10,
    rootOf(agent) { return agent.__root || agent },
    prompt: async () => ({ messageId: 'child' }),
    listDescendants: async () => [],
    namesOf: () => ({ self: 'lead' }),
    capacityOf() {
      return { running: [...agents.values()].filter(agent => agent.status === 'running').length, limit: 10 }
    },
    async resolveName(_caller, name) {
      return String(name).startsWith('sess-') ? String(name) : `sess-${name}`
    },
    async sendMessage(sender, targetId, content, options) {
      sendMessageCalls.push({ sender, targetId, content, options })
      return `msg-${sendMessageCalls.length}`
    },
  }

  const llmCalls = []
  const llmScript = []
  const llm = {
    async resolveModelInfo() {
      return { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }] } }
    },
    // Background notebook check stream: scripted per call; defaults to NO_UPDATE.
    stream(options) {
      llmCalls.push(options)
      const script = llmScript.length ? llmScript.shift() : 'NO_UPDATE'
      return (async function* () {
        if (script instanceof Error) throw script
        const spec = typeof script === 'object' && script !== null ? script : { text: String(script) }
        if (spec.delayMs) await sleep(spec.delayMs)
        if (spec.hang) {
          await new Promise((resolve, reject) => {
            const signal = options.signal
            if (!signal) return resolve()
            if (signal.aborted) return reject(new Error('aborted'))
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        const text = String(spec.text ?? 'NO_UPDATE')
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: spec.finish || { kind: 'stop' } }
      })()
    },
  }

  const sessionQuery = {
    async readSession(id) {
      const agent = agents.get(id)
      return { events: agent?.session.snapshotEvents() || [] }
    },
  }

  const webServer = {
    register(route) {
      routes.push(route)
      webHandler = route.handler
      let active = true
      return () => {
        if (!active) return
        active = false
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
        if (webHandler === route.handler) webHandler = null
      }
    },
  }

  const sessionController = {
    prompt: async (request) => ({ accepted: true, sessionId: request.sessionId }),
  }

  const ctx = {
    services: {
      systemPrompt,
      tools,
      subagents,
      llm,
      sessionQuery,
      webServer,
      sessionController,
      agents: {
        get: id => agents.get(id),
        list: () => [...agents.values()],
      },
    },
    logger: { info() {}, warn() {} },
    get(name) { return this.services[name] },
    on(name, handler) {
      const list = listeners.get(name) || []
      list.push(handler)
      listeners.set(name, list)
      return () => {
        const current = listeners.get(name) || []
        listeners.set(name, current.filter(item => item !== handler))
      }
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') restores.push(disposer)
      return disposer
    },
  }

  const emit = async (name, ...args) => {
    for (const handler of listeners.get(name) || []) await handler(...args)
  }

  function makeAgent(id, opts = {}) {
    const agent = {
      id,
      __root: opts.root || null,
      __isRoot: opts.isRoot !== false,
      status: 'idle',
      events: opts.events || [],
      selections: [],
      restrictions: [],
      followups: [],
      steers: [],
      injected: [],
      appends: [],
      __toolFilters: [],
      options: {},
      session: {
        id,
        header: { cwd: opts.cwd || '/tmp/project' },
        snapshotEvents: () => agent.events,
        append(type, data) {
          agent.appends.push({ type, data })
        },
      },
      model: {
        current: () => opts.current || { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' },
        select: selection => {
          agent.selections.push(selection)
          return Promise.resolve(selection)
        },
      },
      followup(message) { agent.followups.push(message) },
      steer(message) { agent.steers.push(message); return { accepted: true } },
      inject(message) { agent.injected.push(message) },
      ctx: {
        effect(fn) {
          return fn()
        },
        systemPrompt: {
          section(def) {
            agent.sections = agent.sections || new Map()
            agent.sections.set(def.name, def)
            agent.sectionRegistrations = (agent.sectionRegistrations || 0) + 1
            let active = true
            return () => {
              if (!active) return
              active = false
              agent.sectionDisposals = (agent.sectionDisposals || 0) + 1
              if (agent.sections.get(def.name) === def) agent.sections.delete(def.name)
            }
          },
        },
        tools: {
          register(def) {
            const own = agent.__scopedTools || (agent.__scopedTools = new Map())
            if (own.has(def.name)) throw new Error(`tool "${def.name}" is already registered in this scope`)
            own.set(def.name, def)
            let active = true
            return () => {
              if (!active) return
              active = false
              if (own.get(def.name) === def) own.delete(def.name)
              agent.__scopedToolDisposals = (agent.__scopedToolDisposals || 0) + 1
            }
          },
          get(name) {
            return agent.__scopedTools?.get(name) || toolDefs.get(name)
          },
          restrict(filter) {
            agent.restrictions.push(filter)
            agent.__toolFilters.push(filter)
            let active = true
            return () => {
              if (!active) return
              active = false
              const index = agent.__toolFilters.indexOf(filter)
              if (index >= 0) agent.__toolFilters.splice(index, 1)
              agent.disposedRestrictions = (agent.disposedRestrictions || 0) + 1
            }
          },
        },
      },
    }
    if (opts.isRoot !== false) agent.__root = agent
    else agent.__root = opts.root
    agents.set(id, agent)
    return agent
  }

  const root = makeAgent(rootId, { isRoot: true })
  const child = makeAgent(childId, { isRoot: false, root })

  apply(ctx, {
    maxActiveSubagents: 10,
    consultantModeDefault: true,
    mainEffortDefault: 'high',
    subEffortDefault: 'high',
    notebookAutoCheck: true,
    notebookCheckDebounceMs: 5,
  })

  return {
    ctx, root, child, agents, sections, toolDefs, routes, listeners,
    getGuard: () => guard, emit, webHandler: () => webHandler, restores,
    llmCalls, llmScript, makeAgent, sessionController, subagents,
    originalSubagentCalls, sendMessageCalls,
  }
}

function makeReq({ method = 'GET', url = '/', headers = {}, body }) {
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
}

function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      return this
    },
    end(body) {
      this.body = body || ''
      return this
    },
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sectionText = (section) => typeof section?.text === 'function' ? section.text() : String(section?.text ?? '')

test('protocol section is registered once with required exact sentences', async () => {
  const h = makeHarness()
  await h.emit('agent/created', { agent: h.root })
  const def = h.root.sections.get('dsh-consultant:root-system')
  assert.ok(def)
  assert.equal(def.complete, true)
  assert.equal(def.interpolate, false)
  const text = sectionText(def)
  assert.equal((text.match(/\[DSH_CONSULTANT_PROTOCOL_V2\]/g) || []).length, 1)
  assert.ok(text.includes('你是本会话唯一的主AI（顾问AI）。'))
  // The old blocking stop rule is gone; the orchestrator model replaces it.
  assert.ok(!text.includes('不得结束本轮'))
  assert.ok(!text.includes('【停止规则（最重要）】'))
  assert.ok(text.includes('【异步编排与派发（最重要）】'))
  assert.ok(text.includes('你是编排者，不是等待者。'))
  assert.ok(text.includes('不需要你停下来等，也不需要轮询'))
  assert.ok(text.includes('不得派一个等一个'))
  assert.ok(text.includes('【子Agent结果通知，不是用户新需求】'))
  assert.ok(text.includes('子Agent完成通知不是用户新需求'))
  assert.ok(text.includes('所有项目的所有详细内容必须记录在记事本内；'))
  assert.ok(text.includes('【不主动干活与思考节制】'))
  assert.ok(text.includes('日常对话默认思考/推演控制在约 1~2 轮'))
  // Tool boundary + TASK_PLAN protocol are part of the root system prompt.
  assert.ok(text.includes('【工具边界（必须）】'))
  assert.ok(text.includes('你可以随时只读查看文件、联网搜集信息、查看所有子Agent的能力、状态与执行信息'))
  assert.ok(text.includes('但你没有写文件、改文件、执行命令或任何本地实操权限'))
  assert.ok(!text.includes('不能自己看'))
  assert.ok(text.includes('【任务拆解协议（TASK_PLAN，必须）】'))
  assert.ok(text.includes('<<<TASK_PLAN'))
  assert.ok(text.includes('TASK_PLAN>>>'))
  assert.ok(text.includes('子任务ID: T1'))
  assert.ok(text.includes('没有 write/edit/apply_patch/bash/run_code/workflow/ralph'))
  // No prompt text may invite the model to print a notebook check/update in chat.
  assert.ok(!text.includes('是否需要添加或更新记事本记录'))
  assert.ok(!text.includes('<<<NOTEBOOK'))
  assert.ok(text.includes('不要在用户可见回复里提检查、更新、无需更新'))
  assert.ok(text.includes('记事本由后台自动检查和整理'))
  assert.equal(h.sections.has('dsh-consultant:protocol'), false)
})

test('assemble guard appends protocol once and is idempotent', async () => {
  const h = makeHarness()
  const listeners = h.listeners.get('system-prompt/assemble')
  assert.ok(listeners && listeners.length)
  const handler = listeners[listeners.length - 1]
  let calls = 0
  const base = { sections: [{ name: 'dsh-purge', text: 'replaced' }] }
  const next = async () => { calls++; return base }
  const out = await handler(base, {}, next)
  assert.equal(out.sections.filter(s => (s.text || '').includes('[DSH_CONSULTANT_PROTOCOL_V2]')).length, 1)
  const again = await handler(out, {}, async () => out)
  assert.equal(again.sections.filter(s => (s.text || '').includes('[DSH_CONSULTANT_PROTOCOL_V2]')).length, 1)
})

test('root agent loses direct work tools; child loses delegation tools', async () => {
  const h = makeHarness()
  await h.emit('agent/created', { agent: h.root })
  assert.ok(h.root.restrictions.length >= 1)
  const allow = h.root.restrictions.at(-1).allow
  assert.ok(Array.isArray(allow))
  assert.ok(allow.includes('subagent'))
  assert.ok(allow.includes('read'))
  assert.ok(allow.includes('glob'))
  assert.ok(allow.includes('grep'))
  assert.ok(allow.includes('web_search'))
  assert.ok(allow.includes('web_fetch'))
  assert.ok(allow.includes('consultant_subagent_info'))
  assert.ok(allow.includes('consultant_wrapup'))
  assert.ok(allow.includes('consultant_notebook_read'))
  assert.ok(allow.includes('ask_user_question'))
  for (const forbidden of ['bash', 'write', 'edit', 'apply_patch', 'run_code', 'workflow', 'ralph', 'job_list', 'skill', 'todo_write']) {
    assert.ok(!allow.includes(forbidden), `main allow must not include ${forbidden}`)
  }
  // Only management/notebook/context tools remain.
  assert.ok(allow.every(name => [
    'web_search', 'web_fetch', 'read', 'glob', 'grep',
    'subagent', 'subagent_fork', 'send_message', 'list_agents', 'ask_user_question', 'present',
    'consultant_subagent_info', 'consultant_wrapup',
    'consultant_notebook_read', 'consultant_notebook_write',
    'consultant_context_search', 'consultant_context_fetch', 'consultant_context_summary',
  ].includes(name)))

  await h.emit('agent/created', { agent: h.child })
  assert.ok(h.child.restrictions.some(item => Array.isArray(item.deny) && item.deny.includes('subagent')))
})

test('execution gate stays closed until explicit user authorization', async () => {
  const h = makeHarness()
  const guard = h.getGuard()
  const exec = { agent: h.root, name: 'bash', arguments: {} }
  assert.match(guard(exec), /不在主AI白名单内/)
  assert.match(guard({ agent: h.root, name: 'subagent', arguments: {} }), /需要用户明确说/)
  await h.emit('session/event', h.root.session, {
    type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '先不要执行，只是讨论' }] },
  })
  assert.match(guard({ agent: h.root, name: 'subagent', arguments: {} }), /需要用户明确说/)
  await h.emit('session/event', h.root.session, {
    type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '开始执行这个方案' }] },
  })
  // Authorization alone is not enough: a valid TASK_PLAN and subtask id are required.
  assert.match(guard({ agent: h.root, name: 'subagent', arguments: {} }), /\[NEED_TASK_PLAN\]/)
  assert.match(guard({ agent: h.child, name: 'subagent', arguments: {} }), /子Agent不得再创建子Agent/)
})

test('main and sub agent efforts are independent; child effort is passed explicitly', async () => {
  const h = makeHarness()
  await h.emit('agent/created', { agent: h.root })
  await h.emit('agent/created', { agent: h.child })
  assert.ok(h.root.selections.some(s => s.reasoningEffort === 'high'))
  assert.equal(h.root.selections.at(-1).provider, 'deepseek-account')
  assert.ok(h.child.selections.some(s => s.reasoningEffort === 'high'))

  const res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST',
    url: '/dsh-consultant/settings',
    headers: { 'content-type': 'application/json' },
    body: { sessionId: 'root-1', mainEffort: 'low', subEffort: 'max' },
  }), res)
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.ok(h.root.selections.some(s => s.reasoningEffort === 'low'))
  assert.ok(h.child.selections.some(s => s.reasoningEffort === 'max'))
  assert.notEqual(h.root.selections.at(-1).reasoningEffort, h.child.selections.at(-1).reasoningEffort)
})

test('notebook: full overwrite, marker parsing, new session injection, and one-time turn check', async () => {
  const h = makeHarness()
  await h.emit('agent/created', { agent: h.root })
  const writeTool = h.toolDefs.get('consultant_notebook_write')
  const result = await writeTool.execute({ content: '# 项目\n完整内容一' }, { agent: h.root })
  assert.match(result, /覆盖保存/)
  assert.equal(readFileSync(join(process.env.DSH_HOME, 'consultant', 'notebook.md'), 'utf8'), '# 项目\n完整内容一')

  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 3,
    data: { message: { content: [{ type: 'text', text: '更新如下\n<<<NOTEBOOK\n# 项目\n完整内容二\nNOTEBOOK>>>' }] } },
  })
  assert.equal(readFileSync(join(process.env.DSH_HOME, 'consultant', 'notebook.md'), 'utf8'), '# 项目\n完整内容二')

  const notebookSection = h.root.sections.get('dsh-consultant:notebook')
  assert.ok(notebookSection)
  // The existing root keeps its initial snapshot; a NEW session gets the latest.
  assert.ok(!sectionText(notebookSection).includes('完整内容二'))
  const newRoot = h.makeAgent('root-nb-new', { isRoot: true })
  await h.emit('agent/created', { agent: newRoot })
  assert.match(sectionText(newRoot.sections.get('dsh-consultant:root-system')), /完整内容二/)

  await h.emit('session/event', h.root.session, { type: 'turn/start', seq: 4, data: { turn: 1 } })
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 5,
    data: { message: { content: [{ type: 'text', text: '正常回复，不含记事本标记' }] } },
  })
  await h.emit('session/event', h.root.session, { type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } })
  await sleep(10)
  // The notebook self-check followup is retired: no check/"无需更新" turn is injected.
  assert.equal(h.root.followups.length, 0)
  await h.emit('session/event', h.root.session, { type: 'turn/end', seq: 8, data: { turn: 2, reason: { kind: 'completed' } } })
  await sleep(10)
  assert.equal(h.root.followups.length, 0)
  // Auto classification summaries are still ingested in the background.
  const nb = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'consultant', 'notebook.json'), 'utf8'))
  const entries = Object.values(nb.sections).flatMap(section => section.entries)
  assert.ok(entries.some(entry => entry.text.includes('正常回复')))
})

test('context-mode equivalent: per-root SQLite archive, FTS search, raw fetch, summary', async () => {
  const h = makeHarness()
  await h.emit('agent/created', { agent: h.root })
  await h.emit('subagent/start', { id: 'child-1', parentSessionId: 'root-1', provider: 'spawn', runId: 'r1', local: true })
  h.child.events.push(
    { seq: 1, type: 'subagent/descriptor', data: { version: 1, mode: 'continuable', provider: 'spawn', label: 'worker' } },
    { seq: 2, type: 'tool/call', data: { name: 'bash', arguments: JSON.stringify({ command: 'ls -la /tmp/project' }) } },
    { seq: 3, type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'total 0\nfile-a.txt' }] } } },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已完成目录检查' }] } } },
  )
  for (const event of h.child.events.slice(1)) {
    await h.emit('session/event', h.child.session, event)
  }
  await h.emit('subagent/end', {
    id: 'child-1', parentSessionId: 'root-1', provider: 'spawn', runId: 'r1', local: true,
    stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '已完成目录检查' }],
  })

  const search = h.toolDefs.get('consultant_context_search')
  const found = await search.execute({ query: 'file-a' }, { agent: h.root })
  assert.match(found, /ref=/)
  assert.match(found, /session=child-1/)
  const callFound = await search.execute({ query: 'ls -la' }, { agent: h.root })
  assert.match(callFound, /type=tool\/call/)

  const fetch = h.toolDefs.get('consultant_context_fetch')
  const summary = await h.toolDefs.get('consultant_context_summary').execute({}, { agent: h.root })
  assert.match(summary, /调用 bash/)
  assert.match(summary, /file-a\.txt/)

  const ref = /\[ref=(\d+)/.exec(callFound)
  assert.ok(ref)
  const raw = await fetch.execute({ id: Number(ref[1]) }, { agent: h.root })
  assert.match(raw, /ls -la \/tmp\/project/)

  assert.ok(existsSync(join(process.env.DSH_HOME, 'consultant', 'context')))
  assert.ok(readdirSync(join(process.env.DSH_HOME, 'consultant', 'context')).length >= 1)

  // A second root tree must use its own database directory.
  const root2 = h.agents.get('root-1')
  assert.ok(root2)
  const before = readdirSync(join(process.env.DSH_HOME, 'consultant', 'context')).length
  const otherRoot = {
    id: 'root-2',
    session: { id: 'root-2', header: { cwd: '/tmp/project' }, snapshotEvents: () => [] },
    model: { current: () => undefined, select: async () => {} },
    ctx: { systemPrompt: { section: () => () => {} }, tools: { restrict: () => () => {} } },
  }
  h.agents.set('root-2', otherRoot)
  await h.emit('subagent/start', { id: 'child-2', parentSessionId: 'root-2', provider: 'spawn', runId: 'r2', local: true })
  const after = readdirSync(join(process.env.DSH_HOME, 'consultant', 'context')).length
  assert.ok(after > before)
})

test('parent pre-step rewrites child result with label and summary', async () => {
  const h = makeHarness()
  await h.emit('agent/created', { agent: h.root })
  await h.emit('subagent/start', { id: 'child-1', parentSessionId: 'root-1', provider: 'spawn', runId: 'r1', local: true })
  h.child.events.push({ seq: 1, type: 'tool/call', data: { name: 'bash', arguments: JSON.stringify({ command: 'echo hello' }) } })
  await h.emit('session/event', h.child.session, h.child.events[0])
  await h.emit('subagent/end', {
    id: 'child-1', parentSessionId: 'root-1', provider: 'spawn', runId: 'r1', local: true,
    stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'hello 已输出' }],
  })
  const preStep = h.listeners.get('agent/pre-step')[0]
  const decision = {
    kind: 'enter',
    messages: [{
      id: 'm1', role: 'user',
      content: [{ type: 'text', text: 'A'.repeat(5000) }],
      source: { kind: 'subagent-settled', senderSessionId: 'child-1', stopReason: 'completed' },
    }],
  }
  const out = await preStep({ agent: h.root, messages: decision.messages, turn: 1, step: 1 }, async () => decision)
  assert.equal(out.kind, 'enter')
  const text = out.messages[0].content[0].text
  assert.match(text, /^【子Agent结果通知，不是用户新需求】/)
  assert.match(text, /这是你手底下干活AI干的活/)
  assert.match(text, /【行为摘要】/)
  assert.ok(text.length < 5000)
  assert.equal(out.messages[0].source.kind, 'subagent-settled')
})

test('user messages to child sessions are rejected; root messages pass', async () => {
  const h = makeHarness()
  await h.emit('subagent/start', { id: 'child-1', parentSessionId: 'root-1', provider: 'spawn', runId: 'r1', local: true })
  await h.emit('agent/created', { agent: h.root })
  const controller = h.ctx.services.sessionController
  await assert.rejects(() => controller.prompt({ sessionId: 'child-1' }), /子Agent不接受用户消息/)
  const ok = await controller.prompt({ sessionId: 'root-1' })
  assert.equal(ok.accepted, true)
  await assert.rejects(() => h.ctx.services.subagents.prompt({ childSessionId: 'child-1' }), /子Agent不接受用户消息/)
})

test('HTTP state and authorize routes work', async () => {
  const h = makeHarness()
  await h.emit('agent/created', { agent: h.root })
  let res = makeRes()
  await h.webHandler()(makeReq({ url: '/dsh-consultant/state?sessionId=root-1' }), res)
  assert.equal(res.status, 200)
  let data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  assert.equal(data.isChild, false)
  assert.equal(data.consultantMode, true)
  assert.ok(Array.isArray(data.effortOptions))

  res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/authorize', headers: { 'content-type': 'application/json' },
    body: { sessionId: 'root-1', authorized: true },
  }), res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).authorized, true)

  res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/settings', headers: { 'content-type': 'application/json' },
    body: { sessionId: 'root-1', consultantMode: false },
  }), res)
  assert.equal(res.status, 200)
  data = JSON.parse(res.body)
  assert.equal(data.state.consultantMode, false)
})

test('notebook route returns full content and rejects empty overwrite', async () => {
  const h = makeHarness()
  let res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/notebook', headers: { 'content-type': 'application/json' },
    body: { content: '完整记事本内容：项目目标与进展记录。' },
  }), res)
  assert.equal(res.status, 200)
  res = makeRes()
  await h.webHandler()(makeReq({ url: '/dsh-consultant/notebook' }), res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).content, '完整记事本内容：项目目标与进展记录。')
  res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/notebook', headers: { 'content-type': 'application/json' },
    body: { content: '   ' },
  }), res)
  assert.equal(res.status, 400)
})

test('subagents route resolves root from root or child and lists ended children with summary', async () => {
  const h = makeHarness({ rootId: 'root-sub-1', childId: 'child-sub-1' })
  const rootId = h.root.id
  const childId = h.child.id
  await h.emit('agent/created', { agent: h.root })
  await h.emit('agent/created', { agent: h.child })
  await h.emit('subagent/start', { id: childId, parentSessionId: rootId, provider: 'spawn', runId: 'r1', local: true })
  h.child.events.push(
    { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '请检查目录' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已完成目录检查' }] } } },
  )
  for (const event of h.child.events) await h.emit('session/event', h.child.session, event)
  await h.emit('subagent/end', {
    id: childId, parentSessionId: rootId, provider: 'spawn', runId: 'r1', local: true,
    stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '已完成目录检查' }],
  })

  let res = makeRes()
  await h.webHandler()(makeReq({ url: `/dsh-consultant/subagents?sessionId=${rootId}` }), res)
  assert.equal(res.status, 200)
  let data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  assert.equal(data.rootId, rootId)
  assert.equal(data.subagents.length, 1)
  assert.equal(data.subagents[0].id, childId)
  assert.equal(data.subagents[0].parentSessionId, rootId)
  assert.equal(data.subagents[0].state, 'completed')
  assert.match(data.subagents[0].summary, /已完成目录检查/)
  assert.ok(data.subagents[0].startedAt)

  // A child session resolves to the same root.
  res = makeRes()
  await h.webHandler()(makeReq({ url: `/dsh-consultant/subagents?sessionId=${childId}` }), res)
  assert.equal(res.status, 200)
  data = JSON.parse(res.body)
  assert.equal(data.rootId, rootId)
  assert.equal(data.subagents.length, 1)

  res = makeRes()
  await h.webHandler()(makeReq({ url: '/dsh-consultant/subagents' }), res)
  assert.equal(res.status, 400)
})

test('transcript route returns main/sub messages, filters reasoning, truncates and guards membership', async () => {
  const h = makeHarness({ rootId: 'root-tx-1', childId: 'child-tx-1' })
  const rootId = h.root.id
  const childId = h.child.id
  await h.emit('agent/created', { agent: h.root })
  await h.emit('subagent/start', { id: childId, parentSessionId: rootId, provider: 'spawn', runId: 'r1', local: true })
  h.child.events.push(
    { seq: 10, type: 'user/message', data: { content: [{ type: 'text', text: '主AI下发的任务' }] } },
    {
      seq: 11, type: 'assistant/message',
      data: { message: { content: [
        { type: 'thinking', text: '内部推理不应出现' },
        { type: 'text', text: '子Agent的回复' },
      ] } },
    },
    { seq: 12, type: 'user/message', data: { content: [{ type: 'text', text: 'B'.repeat(2500) }] } },
    { seq: 13, type: 'tool/call', data: { name: 'bash', arguments: '{}' } },
  )
  for (const event of h.child.events) await h.emit('session/event', h.child.session, event)

  let res = makeRes()
  await h.webHandler()(makeReq({ url: `/dsh-consultant/transcript?sessionId=${childId}` }), res)
  assert.equal(res.status, 200)
  let data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  assert.equal(data.sessionId, childId)
  assert.equal(data.messages.length, 3)
  assert.deepEqual(data.messages.map(m => m.role), ['main', 'sub', 'main'])
  assert.deepEqual(data.messages.map(m => m.label), ['主AI', '子Agent', '主AI'])
  assert.equal(data.messages[0].text, '主AI下发的任务')
  assert.equal(data.messages[1].text, '子Agent的回复')
  assert.ok(!res.body.includes('内部推理不应出现'))
  assert.ok(data.messages[2].text.length <= 2000)

  // limit returns the most recent N messages in ascending seq order.
  res = makeRes()
  await h.webHandler()(makeReq({ url: `/dsh-consultant/transcript?sessionId=${childId}&limit=2` }), res)
  data = JSON.parse(res.body)
  assert.equal(data.messages.length, 2)
  assert.deepEqual(data.messages.map(m => m.seq), [11, 12])

  // The root session itself is not a subagent transcript.
  res = makeRes()
  await h.webHandler()(makeReq({ url: `/dsh-consultant/transcript?sessionId=${rootId}` }), res)
  assert.equal(res.status, 400)

  // Missing sessionId and cross-site requests are rejected.
  res = makeRes()
  await h.webHandler()(makeReq({ url: '/dsh-consultant/transcript' }), res)
  assert.equal(res.status, 400)
  res = makeRes()
  await h.webHandler()(makeReq({
    url: `/dsh-consultant/subagents?sessionId=${rootId}`,
    headers: { 'sec-fetch-site': 'cross-site' },
  }), res)
  assert.equal(res.status, 403)
})

test('transcript route falls back to the live child session before archive', async () => {
  const h = makeHarness({ rootId: 'root-live-1', childId: 'child-live-1' })
  const rootId = h.root.id
  const childId = h.child.id
  await h.emit('agent/created', { agent: h.root })
  await h.emit('subagent/start', { id: childId, parentSessionId: rootId, provider: 'spawn', runId: 'r1', local: true })
  // Events exist only on the live agent; none were archived via session/event.
  h.child.events.push(
    { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '实时任务' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '实时回复' }] } } },
  )
  const res = makeRes()
  await h.webHandler()(makeReq({ url: `/dsh-consultant/transcript?sessionId=${childId}` }), res)
  assert.equal(res.status, 200)
  const data = JSON.parse(res.body)
  assert.deepEqual(data.messages.map(m => m.text), ['实时任务', '实时回复'])
})

test('notebook structured: auto classification, dedupe, pages route, and full overwrite keeps entries', async () => {
  // This test checks kind detection from a clean notebook; the temp DSH_HOME is shared.
  rmSync(join(process.env.DSH_HOME, 'consultant', 'notebook.json'), { force: true })
  rmSync(join(process.env.DSH_HOME, 'consultant', 'notebook.md'), { force: true })
  const h = makeHarness({ rootId: 'root-nb-1', childId: 'child-nb-1' })
  await h.emit('agent/created', { agent: h.root })
  await h.emit('session/event', h.root.session, {
    type: 'user/message', seq: 1, time: '2026-01-01T00:00:01.000Z',
    data: { content: [{ type: 'text', text: '请帮我设计小说《长夜》的世界观设定和主角人物。' }] },
  })
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 2, time: '2026-01-01T00:00:02.000Z',
    data: { message: { content: [{ type: 'text', text: '我整理了大纲和前三章的伏笔安排，主线冲突会逐步升级。' }] } },
  })
  // Short, system and duplicate messages are skipped.
  await h.emit('session/event', h.root.session, {
    type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: '好的' }] },
  })
  await h.emit('session/event', h.root.session, {
    type: 'user/message', seq: 4, data: { content: [{ type: 'text', text: '<system-reminder>only a reminder</system-reminder>' }] },
  })
  await h.emit('session/event', h.root.session, {
    type: 'user/message', seq: 5,
    data: { content: [{ type: 'text', text: '请帮我设计小说《长夜》的世界观设定和主角人物。' }] },
  })

  const nbPath = join(process.env.DSH_HOME, 'consultant', 'notebook.json')
  let nb = JSON.parse(readFileSync(nbPath, 'utf8'))
  assert.equal(nb.kind, 'novel')
  const allEntries = Object.values(nb.sections).flatMap(sec => sec.entries)
  assert.equal(allEntries.filter(entry => entry.text.includes('世界观设定')).length, 1)
  assert.ok(allEntries.some(entry => entry.role === 'assistant' && entry.text.includes('大纲')))
  assert.ok(!allEntries.some(entry => entry.text === '好的'))

  let res = makeRes()
  await h.webHandler()(makeReq({ url: '/dsh-consultant/notebook/pages' }), res)
  assert.equal(res.status, 200)
  let pages = JSON.parse(res.body)
  assert.equal(pages.ok, true)
  assert.equal(pages.kind, 'novel')
  const titles = pages.pages.map(page => page.title)
  assert.ok(titles.includes('设定'))
  assert.ok(titles.includes('剧情'))
  // Empty categories are skipped; every returned page has real content or entries.
  assert.ok(!titles.includes('钩子'))
  for (const page of pages.pages) assert.ok(String(page.summary || '').trim() || (page.entries || []).length > 0)
  assert.ok(pages.pages.some(page => (page.entries || []).some(entry => entry.text.includes('世界观设定'))))

  // Full overwrite still parses sections and keeps the auto entries.
  const writeTool = h.toolDefs.get('consultant_notebook_write')
  await writeTool.execute({
    content: '# 完整记事本\n\n## 设定\n新设定内容：世界由浮空群岛构成。\n\n## 人物\n主角名叫沈舟。',
  }, { agent: h.root })
  nb = JSON.parse(readFileSync(nbPath, 'utf8'))
  assert.ok(nb.sections['novel:setting'].content.includes('浮空群岛'))
  assert.ok(nb.sections['novel:character'].content.includes('沈舟'))
  assert.ok(nb.sections['novel:setting'].entries.some(entry => entry.text.includes('世界观设定')))

  res = makeRes()
  await h.webHandler()(makeReq({ url: '/dsh-consultant/notebook/pages' }), res)
  pages = JSON.parse(res.body)
  const settingPage = pages.pages.find(page => page.title === '设定' && page.summary.includes('浮空群岛'))
  assert.ok(settingPage)
})

test('no turn-stopping gate: root can stop with subagents running, no review steer', async () => {
  const h = makeHarness({ rootId: 'root-ts-1', childId: 'child-ts-1' })
  await h.emit('agent/created', { agent: h.root })
  // The plugin must not register any blocking turn-stopping hook.
  assert.equal(h.listeners.get('agent/turn-stopping'), undefined)

  await h.emit('subagent/start', {
    id: h.child.id, parentSessionId: h.root.id, provider: 'spawn', runId: 'r1', local: true,
  })
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: '已派发子Agent，我先继续做别的。' }] } },
  })
  // Ending the turn while the child still runs must not wait or steer.
  const started = Date.now()
  await h.emit('session/event', h.root.session, {
    type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } },
  })
  assert.ok(Date.now() - started < 100)
  await sleep(30)
  assert.equal(h.root.steers.length, 0)
  assert.equal(h.root.followups.length, 0)
  assert.equal(h.root.appends.length, 0)
})

test('no blocking gate for child agents either: subagent end does not steer or follow up', async () => {
  const h = makeHarness({ rootId: 'root-ts-2', childId: 'child-ts-2' })
  await h.emit('agent/created', { agent: h.root })
  assert.equal(h.listeners.get('agent/turn-stopping'), undefined)
  await h.emit('subagent/start', {
    id: h.child.id, parentSessionId: h.root.id, provider: 'spawn', runId: 'r1', local: true,
  })
  h.root.status = 'running'
  await h.emit('subagent/end', {
    id: h.child.id, parentSessionId: h.root.id, provider: 'spawn', runId: 'r1', local: true,
    stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '已完成' }],
  })
  await sleep(30)
  assert.equal(h.root.steers.length, 0)
  assert.equal(h.root.followups.length, 0)
  assert.equal(h.root.status, 'running')
})

test('notebookEnabled switch pauses check, ingest, pages and prompt, then restores', async () => {
  const h = makeHarness({ rootId: 'root-en-1', childId: 'child-en-1' })
  await h.emit('agent/created', { agent: h.root })
  let res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/settings', headers: { 'content-type': 'application/json' },
    body: { sessionId: h.root.id, notebookEnabled: false },
  }), res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).state.notebookEnabled, false)

  res = makeRes()
  await h.webHandler()(makeReq({ url: `/dsh-consultant/state?sessionId=${h.root.id}` }), res)
  assert.equal(JSON.parse(res.body).notebookEnabled, false)

  const nbPath = join(process.env.DSH_HOME, 'consultant', 'notebook.json')
  const before = JSON.parse(readFileSync(nbPath, 'utf8')).hashes.length
  await h.emit('session/event', h.root.session, {
    type: 'user/message', seq: 1,
    data: { content: [{ type: 'text', text: '请记录项目目标：做一个自动归类记事本。' }] },
  })
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 2,
    data: { message: { content: [{ type: 'text', text: '项目目标已整理：实现自动归类记事本。' }] } },
  })
  assert.equal(JSON.parse(readFileSync(nbPath, 'utf8')).hashes.length, before)

  res = makeRes()
  await h.webHandler()(makeReq({ url: `/dsh-consultant/notebook/pages?sessionId=${h.root.id}` }), res)
  let pages = JSON.parse(res.body)
  assert.equal(pages.enabled, false)
  assert.equal(pages.pages[0].title, '记事本已关闭')

  await h.emit('session/event', h.root.session, { type: 'turn/start', seq: 3, data: { turn: 1 } })
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 4,
    data: { message: { content: [{ type: 'text', text: '这是一个较长的正常回复，用于验证自动检查不会触发。' }] } },
  })
  await h.emit('session/event', h.root.session, { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } })
  await sleep(30)
  assert.equal(h.root.followups.length, 0)
  // Disabled notebook: no background hidden LLM call either.
  assert.equal(h.llmCalls.length, 0)
  // The existing root keeps its creation-time snapshot; the switch gates
  // checks/pages/ingest but does not rewrite an already-captured prompt.
  assert.ok(!sectionText(h.root.sections.get('dsh-consultant:root-system')).includes('记事本已关闭'))

  res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/settings', headers: { 'content-type': 'application/json' },
    body: { sessionId: h.root.id, notebookEnabled: true },
  }), res)
  res = makeRes()
  await h.webHandler()(makeReq({ url: `/dsh-consultant/notebook/pages?sessionId=${h.root.id}` }), res)
  assert.equal(JSON.parse(res.body).enabled, true)
  await h.emit('session/event', h.root.session, {
    type: 'user/message', seq: 6,
    data: { content: [{ type: 'text', text: '项目需求：新增分页记事本和自动归类。' }] },
  })
  assert.ok(JSON.parse(readFileSync(nbPath, 'utf8')).hashes.length > before)
})

test('extractNotebookOutput matches line-anchored blocks and short blocks never overwrite', async () => {
  const h = makeHarness({ rootId: 'root-ex-1', childId: 'child-ex-1' })
  await h.emit('agent/created', { agent: h.root })
  const nbPath = join(process.env.DSH_HOME, 'consultant', 'notebook.md')
  const longContent = '# 完整笔记\n\n## 设定\n这是完整的设定内容，包含世界观、力量体系与主要冲突，长度足够。'
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: `说明文字：用 <<<NOTEBOOK ... NOTEBOOK>>> 标记包裹。\n\n<<<NOTEBOOK\n${longContent}\nNOTEBOOK>>>\n\n结束。` }] } },
  })
  assert.equal(readFileSync(nbPath, 'utf8').trim(), longContent.trim())

  // The 5-char " ... " block from the inline-example bug must not overwrite.
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 2,
    data: { message: { content: [{ type: 'text', text: '以下是更新：\n<<<NOTEBOOK\n ... \nNOTEBOOK>>>' }] } },
  })
  assert.equal(readFileSync(nbPath, 'utf8').trim(), longContent.trim())

  // Fenced notebook blocks remain supported and inline mentions are ignored.
  const fenceContent = '## 设定\n围栏里的完整设定内容，足够长。'
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 3,
    data: { message: { content: [{ type: 'text', text: `正文示例 <<<NOTEBOOK ... NOTEBOOK>>>\n\`\`\`notebook\n${fenceContent}\n\`\`\`` }] } },
  })
  assert.equal(readFileSync(nbPath, 'utf8').trim(), fenceContent.trim())
})

test('subagent/end never wakes an idle root with a fake review message', async () => {
  const h = makeHarness({ rootId: 'root-fb-1', childId: 'child-fb-1' })
  await h.emit('agent/created', { agent: h.root })
  h.root.status = 'idle'
  await h.emit('subagent/start', {
    id: h.child.id, parentSessionId: h.root.id, provider: 'spawn', runId: 'r1', local: true,
  })
  await h.emit('subagent/end', {
    id: h.child.id, parentSessionId: h.root.id, provider: 'spawn', runId: 'r1', local: true,
    stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '已完成' }],
  })
  await sleep(30)
  // Engine native completion notices wake the root; the plugin adds none.
  assert.equal(h.root.followups.length, 0)
  assert.equal(h.root.steers.length, 0)
  assert.equal(h.root.appends.length, 0)
})

test('send_message rework cap still enforced without any waiting/steer', async () => {
  const h = makeHarness({ rootId: 'root-pd-1', childId: 'child-pd-1' })
  await h.emit('agent/created', { agent: h.root })
  let res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/authorize', headers: { 'content-type': 'application/json' },
    body: { sessionId: h.root.id, authorized: true },
  }), res)
  await h.emit('subagent/start', {
    id: h.child.id, parentSessionId: h.root.id, provider: 'spawn', runId: 'r1', local: true,
  })
  await h.emit('subagent/end', {
    id: h.child.id, parentSessionId: h.root.id, provider: 'spawn', runId: 'r1', local: true, stopReason: 'completed',
  })

  const guard = h.getGuard()
  const exec = { agent: h.root, name: 'send_message', arguments: { target: h.child.id, content: '继续' } }
  assert.equal(guard(exec), undefined)
  assert.equal(guard(exec), undefined)
  assert.match(guard(exec), /最多返工 2 轮/)
  assert.equal(h.listeners.get('agent/turn-stopping'), undefined)
  assert.equal(h.root.steers.length, 0)
  assert.equal(h.root.followups.length, 0)
  assert.equal(h.root.appends.length, 0)
})

// ---------------------------------------------------------------------------
// Background notebook check: hidden, async, independent LLM call.
// ---------------------------------------------------------------------------

async function writeNotebook(h, content) {
  await h.toolDefs.get('consultant_notebook_write').execute({ content }, { agent: h.root })
}

function rootNotebookPaths() {
  return {
    md: join(process.env.DSH_HOME, 'consultant', 'notebook.md'),
    json: join(process.env.DSH_HOME, 'consultant', 'notebook.json'),
  }
}

test('background notebook check: NO_UPDATE is silent and never touches session/agent', async () => {
  const h = makeHarness({ rootId: 'root-bg-1', childId: 'child-bg-1' })
  await h.emit('agent/created', { agent: h.root })
  const { md } = rootNotebookPaths()
  const base = '# 项目记事本\n\n## 项目目标\n记事本里的旧内容：做一个顾问插件。'
  await writeNotebook(h, base)
  h.llmScript.push('NO_UPDATE')

  h.root.events.push(
    { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '继续把插件收尾。' }] } },
  )
  await h.emit('session/event', h.root.session, h.root.events[0])
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 2,
    data: { message: { content: [{ type: 'text', text: '好的，我先检查现有代码。' }] } },
  })
  h.root.events.push(h.root.events.length === 1
    ? { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的，我先检查现有代码。' }] } } }
    : h.root.events[0])
  const eventsBefore = h.root.events.length
  await h.emit('session/event', h.root.session, {
    type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } },
  })
  await sleep(40)

  assert.equal(h.llmCalls.length, 1)
  const call = h.llmCalls[0]
  assert.equal(call.provider, 'deepseek-account')
  assert.equal(call.model, 'deepseek-flash')
  assert.equal(call.purpose, 'consultant-notebook-check')
  assert.equal(call.sessionId, h.root.id)
  assert.ok(call.signal && typeof call.signal.aborted === 'boolean')
  assert.match(call.system, /NO_UPDATE/)
  assert.match(call.system, /<<<CONSULTANT_NOTEBOOK/)
  const input = call.messages[0].content[0].text
  assert.match(input, /【当前完整记事本 notebook\.md】/)
  assert.ok(input.includes('记事本里的旧内容'))
  assert.match(input, /【分类页摘要 notebook\.json/)
  assert.match(input, /【最近可见对话/)
  assert.ok(input.includes('继续把插件收尾'))
  assert.ok(input.includes('好的，我先检查现有代码'))

  // Nothing visible: no followup, no steer, no session append, no extra events.
  assert.equal(h.root.followups.length, 0)
  assert.equal(h.root.steers.length, 0)
  assert.equal(h.root.appends.length, 0)
  assert.equal(h.root.events.length, eventsBefore)
  assert.equal(readFileSync(md, 'utf8'), base)
})

test('background notebook check: valid block overwrites notebook and updates pages, still silently', async () => {
  const h = makeHarness({ rootId: 'root-bg-2', childId: 'child-bg-2' })
  await h.emit('agent/created', { agent: h.root })
  const { md, json } = rootNotebookPaths()
  await writeNotebook(h, '# 项目记事本\n\n## 项目目标\n旧目标内容，长度足够。')
  const updated = '# 项目记事本\n\n## 当前进展\n后台检查写入的新进展：隐藏调用完成。\n\n## 下一步\n继续验收。'
  h.llmScript.push(`思考完毕。\n<<<CONSULTANT_NOTEBOOK\n${updated}\nCONSULTANT_NOTEBOOK>>>\n`)

  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: '阶段总结：进展顺利。' }] } },
  })
  await h.emit('session/event', h.root.session, {
    type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } },
  })
  await sleep(40)

  assert.equal(h.llmCalls.length, 1)
  assert.equal(readFileSync(md, 'utf8').trim(), updated.trim())
  const nb = JSON.parse(readFileSync(json, 'utf8'))
  const sections = Object.values(nb.sections)
  assert.ok(sections.some(sec => String(sec.content).includes('后台检查写入的新进展')))
  assert.ok(sections.some(sec => String(sec.content).includes('继续验收')))
  // The root prompt keeps its creation-time notebook snapshot; later updates
  // are read on demand via consultant_notebook_read, not re-injected.
  assert.ok(!sectionText(h.root.sections.get('dsh-consultant:root-system')).includes('后台检查写入的新进展'))
  assert.ok(!sectionText(h.root.sections.get('dsh-consultant:notebook')).includes('后台检查写入的新进展'))
  assert.match(await h.toolDefs.get('consultant_notebook_read').execute({}, { agent: h.root }), /后台检查写入的新进展/)
  // Still nothing injected into the conversation or agent state.
  assert.equal(h.root.followups.length, 0)
  assert.equal(h.root.steers.length, 0)
  assert.equal(h.root.appends.length, 0)
})

test('background notebook check: provider failures and garbage output change nothing', async () => {
  const h = makeHarness({ rootId: 'root-bg-3', childId: 'child-bg-3' })
  await h.emit('agent/created', { agent: h.root })
  const { md } = rootNotebookPaths()
  const base = '# 项目记事本\n\n## 项目目标\n失败路径也要保留旧内容。'
  await writeNotebook(h, base)

  h.llmScript.push(new Error('upstream exploded'))
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: '第一轮回复。' }] } },
  })
  await h.emit('session/event', h.root.session, {
    type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } },
  })
  await sleep(40)
  assert.equal(readFileSync(md, 'utf8'), base)

  // Error finish, then a too-short/invalid block.
  h.llmScript.push({ text: 'partial', finish: { kind: 'error', failure: { message: 'boom' } } })
  h.llmScript.push('<<<CONSULTANT_NOTEBOOK\n短\nCONSULTANT_NOTEBOOK>>>')
  for (const seq of [3, 5]) {
    await h.emit('session/event', h.root.session, {
      type: 'assistant/message', seq,
      data: { message: { content: [{ type: 'text', text: `回复 ${seq}` }] } },
    })
    await h.emit('session/event', h.root.session, {
      type: 'turn/end', seq: seq + 1, data: { turn: seq, reason: { kind: 'completed' } },
    })
    await sleep(40)
  }
  assert.equal(h.llmCalls.length, 3)
  assert.equal(readFileSync(md, 'utf8'), base)
  assert.equal(h.root.followups.length, 0)
  assert.equal(h.root.steers.length, 0)
  assert.equal(h.root.appends.length, 0)
})

test('background notebook check gates: disabled notebook or consultant mode makes no call', async () => {
  const h = makeHarness({ rootId: 'root-bg-4', childId: 'child-bg-4' })
  await h.emit('agent/created', { agent: h.root })
  const set = async (body) => {
    const res = makeRes()
    await h.webHandler()(makeReq({
      method: 'POST', url: '/dsh-consultant/settings',
      headers: { 'content-type': 'application/json' },
      body: { sessionId: h.root.id, ...body },
    }), res)
    assert.equal(res.status, 200)
  }
  const turn = async (seq) => {
    await h.emit('session/event', h.root.session, {
      type: 'assistant/message', seq,
      data: { message: { content: [{ type: 'text', text: `第 ${seq} 轮可见回复` }] } },
    })
    await h.emit('session/event', h.root.session, {
      type: 'turn/end', seq: seq + 1, data: { turn: seq, reason: { kind: 'completed' } },
    })
    await sleep(40)
  }

  await set({ notebookEnabled: false })
  await turn(1)
  assert.equal(h.llmCalls.length, 0)

  await set({ notebookEnabled: true, consultantMode: false })
  await turn(3)
  assert.equal(h.llmCalls.length, 0)

  await set({ consultantMode: true })
  await turn(5)
  assert.equal(h.llmCalls.length, 1)
  assert.equal(h.root.appends.length, 0)
  assert.equal(h.root.followups.length, 0)
  assert.equal(h.root.steers.length, 0)
})

test('background notebook check does not block the turn end and is fire-and-forget', async () => {
  const h = makeHarness({ rootId: 'root-bg-5', childId: 'child-bg-5' })
  await h.emit('agent/created', { agent: h.root })
  h.llmScript.push({ delayMs: 120, text: 'NO_UPDATE' })

  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: '一轮正常回复。' }] } },
  })
  const started = Date.now()
  await h.emit('session/event', h.root.session, {
    type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } },
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 80, `turn/end waited for the background call (${elapsed}ms)`)
  await sleep(200)
  assert.equal(h.llmCalls.length, 1)
})

test('background notebook check coalesces turns while running and runs again after finish', async () => {
  const h = makeHarness({ rootId: 'root-bg-6', childId: 'child-bg-6' })
  await h.emit('agent/created', { agent: h.root })
  const { md } = rootNotebookPaths()
  const updated = '# 项目记事本\n\n## 当前进展\n第二轮合并检查写入的进展内容，足够长。'
  h.llmScript.push({ delayMs: 80, text: 'NO_UPDATE' })
  h.llmScript.push({ delayMs: 10, text: `<<<CONSULTANT_NOTEBOOK\n${updated}\nCONSULTANT_NOTEBOOK>>>` })

  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: '第一轮回复。' }] } },
  })
  await h.emit('session/event', h.root.session, {
    type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } },
  })
  await sleep(25)
  assert.equal(h.llmCalls.length, 1) // first call is running
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 3,
    data: { message: { content: [{ type: 'text', text: '第二轮回复。' }] } },
  })
  await h.emit('session/event', h.root.session, {
    type: 'turn/end', seq: 4, data: { turn: 2, reason: { kind: 'completed' } },
  })
  // While the first call is still in flight, no overlapping second call starts.
  assert.equal(h.llmCalls.length, 1)
  await sleep(200)
  assert.equal(h.llmCalls.length, 2)
  assert.equal(readFileSync(md, 'utf8').trim(), updated.trim())
  assert.equal(h.root.followups.length, 0)
  assert.equal(h.root.appends.length, 0)
})

test('background notebook check is cancelled and timers cleared on dispose', async () => {
  const h = makeHarness({ rootId: 'root-bg-7', childId: 'child-bg-7' })
  await h.emit('agent/created', { agent: h.root })
  const { md } = rootNotebookPaths()
  const base = '# 项目记事本\n\n## 项目目标\n取消时不应写入。'
  await writeNotebook(h, base)
  h.llmScript.push({ hang: true })

  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: '回复后立刻卸载插件。' }] } },
  })
  await h.emit('session/event', h.root.session, {
    type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } },
  })
  await sleep(30)
  assert.equal(h.llmCalls.length, 1)
  const signal = h.llmCalls[0].signal
  assert.equal(signal.aborted, false)
  for (const dispose of h.restores) dispose()
  assert.equal(signal.aborted, true)
  await sleep(30)
  assert.equal(readFileSync(md, 'utf8'), base)
  // A later turn end on the disposed plugin instance must not call again.
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 3,
    data: { message: { content: [{ type: 'text', text: '卸载后的回复。' }] } },
  })
  await h.emit('session/event', h.root.session, {
    type: 'turn/end', seq: 4, data: { turn: 2, reason: { kind: 'completed' } },
  })
  await sleep(30)
  assert.equal(h.llmCalls.length, 1)
})

// ---------------------------------------------------------------------------
// Root whitelist, TASK_PLAN dispatcher validation, root prompt override,
// route correction and subagent info.
// ---------------------------------------------------------------------------

test('rootTools in /state exposes read-only + management tools and no write/exec tools', async () => {
  const h = makeHarness({ rootId: 'root-rt-1', childId: 'child-rt-1' })
  await h.emit('agent/created', { agent: h.root })
  const res = makeRes()
  await h.webHandler()(makeReq({ url: `/dsh-consultant/state?sessionId=${h.root.id}` }), res)
  assert.equal(res.status, 200)
  const data = JSON.parse(res.body)
  assert.ok(Array.isArray(data.rootTools))
  for (const name of [
    'read', 'glob', 'grep', 'web_search', 'web_fetch',
    'subagent', 'send_message', 'list_agents', 'terminate_agent', 'consultant_subagent_info',
    'consultant_notebook_read', 'consultant_notebook_write',
    'consultant_context_search', 'consultant_context_fetch', 'consultant_context_summary',
    'ask_user_question', 'present',
  ]) {
    assert.ok(data.rootTools.includes(name), `rootTools missing ${name}`)
  }
  // Pooling cannot be bypassed through subagent_fork any more.
  assert.ok(!data.rootTools.includes('subagent_fork'), 'rootTools must not include subagent_fork')
  for (const name of ['write', 'edit', 'apply_patch', 'bash', 'run_code', 'workflow', 'ralph', 'skill', 'todo_write', 'job_list']) {
    assert.ok(!data.rootTools.includes(name), `rootTools must not include ${name}`)
  }
})

test('re-applying the plugin (hot reload) re-restricts existing live roots with the final whitelist', async () => {
  const h = makeHarness({ rootId: 'root-hot-1', childId: 'child-hot-1' })
  await h.emit('agent/created', { agent: h.root })
  const before = h.root.restrictions.length
  plugin.apply(h.ctx, {
    maxActiveSubagents: 10,
    consultantModeDefault: true,
    mainEffortDefault: 'high',
    subEffortDefault: 'high',
    notebookCheckDebounceMs: 5,
  })
  assert.ok(h.root.restrictions.length > before)
  const latest = h.root.restrictions.at(-1)
  assert.ok(latest.allow.includes('read'))
  assert.ok(latest.allow.includes('web_search'))
  assert.ok(latest.allow.includes('consultant_subagent_info'))
  assert.ok(!latest.allow.includes('write'))
  assert.ok(!latest.allow.includes('bash'))
  assert.ok(!latest.allow.includes('run_code'))
  // The re-applied plugin still registers the root system prompt.
  assert.ok(h.root.sections.get('dsh-consultant:root-system'))
})

test('plugin lifecycle: cleanup removes agent sections/restrictions, routes, wrappers and aborts background checks', async () => {
  const h = makeHarness({ rootId: 'root-life-1', childId: 'child-life-1' })
  await h.emit('agent/created', { agent: h.root })
  await h.emit('agent/created', { agent: h.child })

  assert.ok(h.root.sections.get('dsh-consultant:root-system'))
  assert.ok(h.root.sections.get('dsh-consultant:notebook'))
  assert.ok(h.child.sections.get('dsh-consultant:child-role'))
  assert.equal(h.root.__toolFilters.length, 1)
  assert.equal(h.child.__toolFilters.length, 1)
  assert.equal(h.routes.length, 1)
  assert.ok(h.getGuard())
  assert.equal(h.ctx.services.sessionController.__dshConsultantWrapped, true)
  assert.equal(h.subagents.__dshConsultantPromptWrapped, true)

  // Start an in-flight background notebook check so cleanup must abort it.
  await writeNotebook(h, '# 项目记事本\n\n## 过程\n生命周期清理测试。')
  h.llmScript.push({ hang: true })
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: '回复后卸载插件。' }] } },
  })
  await h.emit('session/event', h.root.session, {
    type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } },
  })
  await sleep(30)
  assert.equal(h.llmCalls.length, 1)
  assert.equal(h.llmCalls[0].signal.aborted, false)

  for (const dispose of h.restores) await dispose()
  await sleep(30)

  // Timer/in-flight LLM check cancelled.
  assert.equal(h.llmCalls[0].signal.aborted, true)
  // Prompt sections removed (root falls back to engine defaults).
  assert.equal(h.root.sections.has('dsh-consultant:root-system'), false)
  assert.equal(h.root.sections.has('dsh-consultant:notebook'), false)
  assert.equal(h.child.sections.has('dsh-consultant:child-role'), false)
  // Tool restrictions lifted; engine tools are exposed again.
  assert.equal(h.root.__toolFilters.length, 0)
  assert.equal(h.child.__toolFilters.length, 0)
  assert.ok(h.root.disposedRestrictions >= 1)
  assert.ok(h.child.disposedRestrictions >= 1)
  const restored = h.ctx.services.tools.getAll(h.root).map(tool => tool.name)
  for (const name of ['read', 'bash', 'write', 'edit', 'apply_patch', 'run_code', 'web_search']) {
    assert.ok(restored.includes(name), `engine tool ${name} was not restored`)
  }
  // Plugin tools, routes and guard are gone.
  assert.equal(h.toolDefs.has('consultant_notebook_read'), false)
  assert.equal(h.routes.length, 0)
  assert.equal(h.webHandler(), null)
  assert.equal(h.getGuard(), null)
  // Routing wrappers restored: child session/user prompt no longer rejected.
  assert.equal(h.ctx.services.sessionController.__dshConsultantWrapped, false)
  assert.equal(h.subagents.__dshConsultantPromptWrapped, false)
  const childResult = await h.sessionController.prompt({ sessionId: h.child.id })
  assert.equal(childResult.accepted, true)
  assert.deepEqual(await h.subagents.prompt(), { messageId: 'child' })
  // The assemble waterfall no longer replaces the engine's own prompt.
  const engineAssembly = { sections: [{ name: 'engine-default', text: 'engine default prompt' }] }
  const assemble = h.listeners.get('system-prompt/assemble')?.[0]
  assert.ok(assemble)
  const assembled = await assemble(engineAssembly, { agent: h.root }, async () => engineAssembly)
  assert.deepEqual(assembled.sections, engineAssembly.sections)

  // Cleanup is idempotent: repeating every disposer is harmless.
  for (const dispose of h.restores) await dispose()
  assert.equal(h.root.__toolFilters.length, 0)
  assert.equal(h.child.__toolFilters.length, 0)
  assert.equal(h.routes.length, 0)
})

test('plugin lifecycle: cleanup then re-apply is idempotent and does not stack masks or sections', async () => {
  const h = makeHarness({ rootId: 'root-life-2', childId: 'child-life-2' })
  await h.emit('agent/created', { agent: h.root })
  await h.emit('agent/created', { agent: h.child })
  const rootRegistrations = h.root.sectionRegistrations
  const childRegistrations = h.child.sectionRegistrations
  assert.equal(h.root.__toolFilters.length, 1)
  assert.equal(h.child.__toolFilters.length, 1)

  for (const dispose of h.restores) await dispose()
  assert.equal(h.root.sections.size, 0)
  assert.equal(h.child.sections.size, 0)
  assert.equal(h.root.__toolFilters.length, 0)
  assert.equal(h.child.__toolFilters.length, 0)

  const before = h.restores.length
  plugin.apply(h.ctx, {
    maxActiveSubagents: 10,
    consultantModeDefault: true,
    mainEffortDefault: 'high',
    subEffortDefault: 'high',
    notebookCheckDebounceMs: 5,
  })
  const secondEffects = h.restores.slice(before)
  await h.emit('agent/created', { agent: h.root })
  await h.emit('agent/created', { agent: h.child })

  // Each agent gets exactly one active section set and one active restriction.
  assert.ok(h.root.sections.get('dsh-consultant:root-system'))
  assert.ok(h.child.sections.get('dsh-consultant:child-role'))
  assert.equal(h.root.sectionRegistrations, rootRegistrations * 2)
  assert.equal(h.child.sectionRegistrations, childRegistrations * 2)
  assert.equal(h.root.__toolFilters.length, 1)
  assert.equal(h.child.__toolFilters.length, 1)
  assert.equal(h.root.restrictions.length, 2)
  assert.equal(h.child.restrictions.length, 2)
  assert.equal(h.routes.length, 1)
  assert.ok(h.sessionController.__dshConsultantWrapped)

  for (const dispose of secondEffects) await dispose()
  assert.equal(h.root.sections.size, 0)
  assert.equal(h.child.sections.size, 0)
  assert.equal(h.root.__toolFilters.length, 0)
  assert.equal(h.child.__toolFilters.length, 0)
  assert.equal(h.routes.length, 0)
  assert.equal(h.sessionController.__dshConsultantWrapped, false)
  assert.equal(h.getGuard(), null)
})

test('plugin lifecycle: default effort applied at agent creation is restored unless the user changed it', async () => {
  // Use a fresh state directory: an earlier test deliberately changes the
  // profile-wide main/sub effort defaults through the settings route.
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-consultant-life-'))
  try {
    const h = makeHarness({ rootId: 'root-life-3', childId: 'child-life-3' })
    const trackModel = (agent) => {
      let current = { ...agent.model.current() }
      agent.model.current = () => ({ ...current })
      agent.model.select = async (selection) => {
        agent.selections.push(selection)
        current = { ...current, ...selection }
        return selection
      }
    }
    trackModel(h.root)
    trackModel(h.child)

    await h.emit('agent/created', { agent: h.root })
    await h.emit('agent/created', { agent: h.child })
    assert.equal(h.root.model.current().reasoningEffort, 'high')
    assert.equal(h.child.model.current().reasoningEffort, 'high')

    // The user later changes the child effort manually; cleanup must keep it.
    await h.child.model.select({
      provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max',
    })

    for (const dispose of h.restores) await dispose()
    assert.equal(h.root.model.current().reasoningEffort, 'low')
    assert.equal(h.root.selections.at(-1).reasoningEffort, 'low')
    assert.equal(h.child.model.current().reasoningEffort, 'max')
    assert.ok(!h.child.selections.slice(-1).some(item => item.reasoningEffort === 'low'))
  } finally {
    process.env.DSH_HOME = previousHome
  }
})

test('TASK_PLAN: capture, validate, reject, and require subtask ids on new dispatches', async () => {
  const h = makeHarness({ rootId: 'root-tp-1', childId: 'child-tp-1' })
  await h.emit('agent/created', { agent: h.root })
  let res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/authorize', headers: { 'content-type': 'application/json' },
    body: { sessionId: h.root.id, authorized: true },
  }), res)
  const guard = h.getGuard()
  const dispatch = (args) => guard({ agent: h.root, name: 'subagent', arguments: args })

  // No plan yet.
  assert.match(dispatch({ prompt: '子任务ID: T1\n做点事' }), /\[NEED_TASK_PLAN\]/)

  const validPlan = {
    goal: '修复插件两组问题',
    subtasks: [
      { id: 'T1', title: '后台记事本检查', input: 'lib/index.js', action: '实现隐藏 LLM 后台检查', output: '补丁与测试', acceptance: '测试通过且无前台消息', depends_on: [], parallelizable: true },
      { id: 'T2', title: '异步编排', input: 'prompt.md', action: '移除阻塞并更新提示词', output: '提示词与测试', acceptance: '无 turn-stopping 注册', depends_on: [], parallelizable: true },
    ],
  }
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: `计划如下：\n<<<TASK_PLAN\n${JSON.stringify(validPlan)}\nTASK_PLAN>>>` }] } },
  })
  assert.equal(dispatch({ prompt: '子任务ID: T1\n实现后台检查', description: 'T1' }), undefined)
  assert.equal(dispatch({ name: 'T2-worker', description: '子任务ID: T2', prompt: '移除阻塞' }), undefined)
  assert.match(dispatch({ prompt: '把这个做完', description: '随便' }), /\[MISSING_SUBTASK_ID\]/)
  assert.match(dispatch({ prompt: '把这个做完' }), /T1, T2/)

  // Missing field -> invalid.
  const missingField = JSON.parse(JSON.stringify(validPlan))
  delete missingField.subtasks[0].acceptance
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 2,
    data: { message: { content: [{ type: 'text', text: `<<<TASK_PLAN\n${JSON.stringify(missingField)}\nTASK_PLAN>>>` }] } },
  })
  assert.match(dispatch({ prompt: '子任务ID: T1' }), /\[TASK_PLAN_INVALID\]/)
  assert.match(dispatch({ prompt: '子任务ID: T1' }), /缺少 acceptance/)

  // Single subtask that is the whole project -> invalid.
  const wholeProject = {
    goal: '完整实现整个项目',
    subtasks: [{
      id: 'T1', title: '完整实现整个项目', input: '全部代码', action: '完成全部功能与修复',
      output: '整个项目', acceptance: '全部通过', depends_on: [], parallelizable: true,
    }],
  }
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 3,
    data: { message: { content: [{ type: 'text', text: `<<<TASK_PLAN\n${JSON.stringify(wholeProject)}\nTASK_PLAN>>>` }] } },
  })
  assert.match(dispatch({ prompt: '子任务ID: T1' }), /\[TASK_PLAN_INVALID\]/)
  assert.match(dispatch({ prompt: '子任务ID: T1' }), /整包大任务/)
})

test('TASK_PLAN falls back to scanning session events when no live capture exists', async () => {
  const h = makeHarness({ rootId: 'root-tp-2', childId: 'child-tp-2' })
  await h.emit('agent/created', { agent: h.root })
  let res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/authorize', headers: { 'content-type': 'application/json' },
    body: { sessionId: h.root.id, authorized: true },
  }), res)
  const plan = {
    goal: '探索代码',
    subtasks: [{ id: 'E1', title: '只读探索', input: 'src 目录', action: '搜索并总结关键函数', output: '摘要', acceptance: '列出函数与位置', depends_on: [], parallelizable: true }],
  }
  h.root.events.push({
    seq: 1, type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: `<<<TASK_PLAN\n${JSON.stringify(plan)}\nTASK_PLAN>>>` }] } },
  })
  assert.equal(h.getGuard()({ agent: h.root, name: 'subagent', arguments: { prompt: '子任务ID: E1\n探索 src' } }), undefined)
})

function taskPlanW() {
  return {
    goal: '修复顾问插件并安装验证',
    subtasks: [
      {
        id: 'W1', title: '修复提示词与守卫', input: 'lib/index.js', action: '更新 TASK_PLAN 协议与派发守卫',
        output: '补丁与测试', acceptance: 'node --test 全部通过', depends_on: [], parallelizable: false,
      },
      {
        id: 'W2', title: '安装验证', input: 'profile web', action: '安装插件并校验配置',
        output: '校验结果', acceptance: 'dump-config 包含插件与并发上限', depends_on: ['W1'], parallelizable: false,
      },
    ],
  }
}

function taskPlanWI() {
  const plan = taskPlanW()
  plan.subtasks.push({
    id: 'I1', title: '收尾安装任务', input: 'profile web', action: '执行最终安装并核对配置',
    output: '安装报告', acceptance: '插件行与 bundles 正常', depends_on: ['W2'], parallelizable: false,
  })
  return plan
}

async function authorizeRoot(h) {
  const res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/authorize', headers: { 'content-type': 'application/json' },
    body: { sessionId: h.root.id, authorized: true },
  }), res)
}

test('TASK_PLAN prompt rules forbid invented ids and require fixing after guard errors', async () => {
  const h = makeHarness({ rootId: 'root-tp-rules', childId: 'child-tp-rules' })
  await h.emit('agent/created', { agent: h.root })
  const rootText = sectionText(h.root.sections.get('dsh-consultant:root-system'))
  assert.ok(rootText.includes('严禁编造不存在的ID'))
  assert.ok(rootText.includes('子任务ID核验（硬规则）'))
  assert.ok(rootText.includes('先有计划再派发（硬规则）'))
  assert.ok(rootText.includes('禁止原样或近似重试'))
  assert.ok(rootText.includes('[REPEATED_SUBTASK_ID]'))
  assert.ok(rootText.includes('必须先更新/新增完整 TASK_PLAN'))
  // Existing rules are all still there.
  assert.ok(rootText.includes('【异步编排与派发（最重要）】'))
  assert.ok(rootText.includes('【工具边界（必须）】'))
  assert.ok(rootText.includes('【总对话结束收尾检查（必须）】'))

  const mirrorPath = join(process.env.DSH_HOME, 'consultant', 'prompt.md')
  const mirror = readFileSync(mirrorPath, 'utf8')
  assert.ok(mirror.includes('严禁编造不存在的ID'))
  assert.ok(mirror.includes('[REPEATED_SUBTASK_ID]'))
  assert.equal((mirror.match(/\[DSH_CONSULTANT_PROTOCOL_V2\]/g) || []).length, 1)
  // The bundled prompt.md documents the same hard rules.
  const bundled = readFileSync(new URL('../prompt.md', import.meta.url), 'utf8')
  assert.ok(bundled.includes('严禁编造不存在的ID'))
  assert.ok(bundled.includes('[REPEATED_SUBTASK_ID]'))

  // Re-applying the plugin updates the mirror idempotently (no duplicate block).
  plugin.apply(h.ctx, {
    maxActiveSubagents: 10,
    consultantModeDefault: true,
    mainEffortDefault: 'high',
    subEffortDefault: 'high',
    notebookCheckDebounceMs: 5,
  })
  const mirrorAgain = readFileSync(mirrorPath, 'utf8')
  assert.equal(mirrorAgain, mirror)
  assert.equal((mirrorAgain.match(/\[DSH_CONSULTANT_PROTOCOL_V2\]/g) || []).length, 1)
})

test('TASK_PLAN guard messages list available ids and next step; any bogus id rejects multi-reference', async () => {
  const h = makeHarness({ rootId: 'root-tp-msg', childId: 'child-tp-msg' })
  await h.emit('agent/created', { agent: h.root })
  await authorizeRoot(h)
  const guard = h.getGuard()
  const dispatch = (args) => guard({ agent: h.root, name: 'subagent', arguments: args })
  const capture = async (seq, plan) => {
    await h.emit('session/event', h.root.session, {
      type: 'assistant/message', seq,
      data: { message: { content: [{ type: 'text', text: `<<<TASK_PLAN\n${JSON.stringify(plan)}\nTASK_PLAN>>>` }] } },
    })
  }

  // No plan yet.
  const noPlan = dispatch({ prompt: '子任务ID: W1\n做A' })
  assert.match(noPlan, /\[NEED_TASK_PLAN\]/)
  assert.match(noPlan, /当前可用子任务ID：无/)
  assert.match(noPlan, /使用现有ID／先更新TASK_PLAN新增ID/)

  // Invalid plan: still lists "no available id" plus the next step.
  const badPlan = taskPlanW()
  delete badPlan.subtasks[0].acceptance
  await capture(1, badPlan)
  const invalid = dispatch({ prompt: '子任务ID: W1\n做A' })
  assert.match(invalid, /\[TASK_PLAN_INVALID\]/)
  assert.match(invalid, /当前可用子任务ID：无/)
  assert.match(invalid, /使用现有ID／先更新TASK_PLAN新增ID/)
  assert.match(invalid, /缺少 acceptance/)

  // Valid plan but no id reference at all.
  await capture(2, taskPlanW())
  const missing = dispatch({ prompt: '把这个做完' })
  assert.match(missing, /\[MISSING_SUBTASK_ID\]/)
  assert.match(missing, /当前可用子任务ID：W1, W2/)
  assert.match(missing, /本次没有在 prompt\/description\/name 中写任何/)
  assert.match(missing, /改用当前可用子任务ID重新派发/)
  assert.match(missing, /先输出新的完整 TASK_PLAN 新增该子任务/)

  // One valid id plus one bogus id still rejects and names the bogus id.
  await capture(3, taskPlanW())
  const multi = dispatch({ prompt: '子任务ID: W1\n做A\n子任务ID: J9\n做B' })
  assert.match(multi, /\[MISSING_SUBTASK_ID\]/)
  assert.match(multi, /当前可用子任务ID：W1, W2/)
  assert.match(multi, /本次使用的无效子任务ID：J9/)
  assert.ok(!multi.includes('本次使用的无效子任务ID：W1'))

  // Valid references dispatch normally and clear the failure memory.
  assert.equal(dispatch({ prompt: '子任务ID: W1\n做A' }), undefined)
})

test('TASK_PLAN dispatch: invented I1 fails, repeat gets REPEATED_SUBTASK_ID, W1 and new-plan I1 pass', async () => {
  const h = makeHarness({ rootId: 'root-tp-rep', childId: 'child-tp-rep' })
  await h.emit('agent/created', { agent: h.root })
  await authorizeRoot(h)
  const guard = h.getGuard()
  const dispatch = (args) => guard({ agent: h.root, name: 'subagent', arguments: args })
  const capture = async (seq, plan) => {
    await h.emit('session/event', h.root.session, {
      type: 'assistant/message', seq,
      data: { message: { content: [{ type: 'text', text: `<<<TASK_PLAN\n${JSON.stringify(plan)}\nTASK_PLAN>>>` }] } },
    })
  }
  await capture(1, taskPlanW())

  const invented = {
    name: 'installer', description: '安装收尾 I1',
    prompt: '子任务ID: I1\n执行最后安装和收尾验证，完成后汇报。',
  }
  const first = dispatch(invented)
  assert.match(first, /\[MISSING_SUBTASK_ID\]/)
  assert.match(first, /当前可用子任务ID：W1, W2/)
  assert.match(first, /本次使用的无效子任务ID：I1/)
  assert.match(first, /改用当前可用子任务ID重新派发/)
  assert.match(first, /先输出新的完整 TASK_PLAN 新增该子任务/)

  // Same invented id again, even reworded: blocked with structured correction.
  const second = dispatch({
    name: 'install-2', description: '安装收尾（再次）',
    prompt: '子任务ID: I1\n换一种说法重新安装并验证。',
  })
  assert.match(second, /\[REPEATED_SUBTASK_ID\]/)
  assert.match(second, /原错误类型：\[MISSING_SUBTASK_ID\]/)
  assert.match(second, /上次派发已被守卫拒绝/)
  assert.match(second, /本次调用已被阻止，不会到达引擎执行/)
  assert.match(second, /当前可用子任务ID：W1, W2/)
  assert.match(second, /禁止原样或近似重试/)
  assert.match(second, /改用当前可用子任务ID重新派发/)
  assert.notEqual(second, undefined)

  // Switching to a real planned id passes and clears the failure memory.
  assert.equal(dispatch({
    name: 'W1-worker', description: '子任务ID: W1 修复提示词',
    prompt: '子任务ID: W1\n按计划修复 TASK_PLAN 协议与派发守卫。',
  }), undefined)
  // With the memory cleared, another invented id is a normal first failure.
  assert.match(dispatch(invented), /\[MISSING_SUBTASK_ID\]/)

  // A new full TASK_PLAN that adds I1 makes the same dispatch valid.
  await capture(2, taskPlanWI())
  assert.equal(dispatch(invented), undefined)
})

test('TASK_PLAN failure memory expires after the TTL instead of poisoning the session', async () => {
  const h = makeHarness({ rootId: 'root-tp-ttl', childId: 'child-tp-ttl' })
  await h.emit('agent/created', { agent: h.root })
  await authorizeRoot(h)
  const guard = h.getGuard()
  const dispatch = (args) => guard({ agent: h.root, name: 'subagent', arguments: args })
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: `<<<TASK_PLAN\n${JSON.stringify(taskPlanW())}\nTASK_PLAN>>>` }] } },
  })
  const invented = { prompt: '子任务ID: I1\n安装收尾', description: '安装', name: 'installer' }
  const realNow = Date.now
  try {
    Date.now = () => 1_000_000
    assert.match(dispatch(invented), /\[MISSING_SUBTASK_ID\]/)
    Date.now = () => 1_000_000 + 9 * 60 * 1000
    assert.match(dispatch(invented), /\[REPEATED_SUBTASK_ID\]/)
    // Past the 10-minute TTL the record is ignored and the ordinary error returns.
    Date.now = () => 1_000_000 + 10 * 60 * 1000 + 1
    assert.match(dispatch(invented), /\[MISSING_SUBTASK_ID\]/)
  } finally {
    Date.now = realNow
  }
})

test('root system prompt exposes the active TASK_PLAN ids and follows plan updates', async () => {
  const h = makeHarness({ rootId: 'root-tp-prompt', childId: 'child-tp-prompt' })
  await h.emit('agent/created', { agent: h.root })
  const assemble = h.listeners.get('system-prompt/assemble').at(-1)
  const base = { sections: [] }
  const assembleFor = (ctx = { agent: h.root }, input = base) => assemble(input, ctx, async () => input)

  let out = await assembleFor()
  assert.ok(out.sections[0].text.includes('【当前活跃 TASK_PLAN】'))
  assert.ok(out.sections[0].text.includes('可用子任务ID：无'))
  assert.ok(out.sections[0].text.includes('当前无活跃TASK_PLAN'))

  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: `<<<TASK_PLAN\n${JSON.stringify(taskPlanW())}\nTASK_PLAN>>>` }] } },
  })
  out = await assembleFor()
  assert.ok(out.sections[0].text.includes('可用子任务ID：W1, W2'))
  assert.ok(out.sections[0].text.includes('goal：修复顾问插件并安装验证'))
  assert.ok(out.sections[0].text.includes('- W1｜'))
  assert.ok(out.sections[0].text.includes('严禁编造列表外ID'))

  // Re-assembling from a previous assemble output does not duplicate the block.
  const again = await assembleFor({ agent: h.root }, out)
  assert.equal((again.sections[0].text.match(/\[\[DSH_ACTIVE_TASK_PLAN_BEGIN\]\]/g) || []).length, 1)

  // Plan update: a new TASK_PLAN adding I1 is visible on the next assemble.
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 2,
    data: { message: { content: [{ type: 'text', text: `<<<TASK_PLAN\n${JSON.stringify(taskPlanWI())}\nTASK_PLAN>>>` }] } },
  })
  const updated = await assembleFor()
  assert.ok(updated.sections[0].text.includes('可用子任务ID：W1, W2, I1'))
  assert.ok(updated.sections[0].text.includes('- I1｜'))

  // Even without a context agent, the session's live plan is shown.
  const sessionOnly = await assembleFor({ session: h.root.session })
  assert.ok(sessionOnly.sections[0].text.includes('可用子任务ID：W1, W2, I1'))
})

test('root system prompt is complete, static-snapshot, has no coding defaults; child prompt untouched', async () => {
  const h = makeHarness({ rootId: 'root-rp-1', childId: 'child-rp-1' })
  await h.emit('agent/created', { agent: h.root })
  await h.toolDefs.get('consultant_notebook_write').execute({
    content: '# 初始记事本\n\n## 项目目标\n初始快照内容：顾问编排。',
  }, { agent: h.root })
  const snapRoot = h.makeAgent('root-rp-2', { isRoot: true })
  await h.emit('agent/created', { agent: snapRoot })
  const def = snapRoot.sections.get('dsh-consultant:root-system')
  assert.ok(def)
  assert.equal(def.complete, true)
  const initialText = sectionText(def)
  assert.equal((initialText.match(/\[DSH_CONSULTANT_PROTOCOL_V2\]/g) || []).length, 1)
  assert.ok(initialText.includes('初始快照内容：顾问编排'))
  assert.ok(initialText.includes('你可以随时只读查看文件、联网搜集信息'))
  assert.ok(initialText.includes('但你没有写文件、改文件、执行命令或任何本地实操权限'))
  assert.ok(initialText.includes('【任务拆解协议（TASK_PLAN，必须）】'))
  assert.ok(!initialText.includes('不能自己看'))
  assert.ok(!initialText.includes('需要了解代码/文件细节时必须派子Agent'))

  // Notebook updates after creation do NOT rewrite the captured root prompt.
  await h.toolDefs.get('consultant_notebook_write').execute({
    content: '# 初始记事本\n\n## 项目目标\n后来更新的内容：不应自动重注入。',
  }, { agent: snapRoot })
  assert.equal(sectionText(def), initialText)
  // But a brand-new session gets the latest notebook once.
  const freshRoot = h.makeAgent('root-rp-3', { isRoot: true })
  await h.emit('agent/created', { agent: freshRoot })
  assert.ok(sectionText(freshRoot.sections.get('dsh-consultant:root-system')).includes('后来更新的内容：不应自动重注入'))

  // Final assemble waterfall converges root sections to the consultant prompt.
  const handler = h.listeners.get('system-prompt/assemble').at(-1)
  const base = {
    sections: [{ name: 'engine-coding', order: 1, text: '先读取文件再修改，然后运行命令。' }],
    contexts: [{ name: 'env', text: 'ctx' }],
    variables: {},
  }
  const out = await handler(base, { agent: snapRoot }, async () => base)
  assert.equal(out.sections.length, 1)
  assert.equal(out.sections[0].name, 'dsh-consultant:root-system')
  assert.ok(out.sections[0].text.includes('[DSH_CONSULTANT_PROTOCOL_V2]'))
  assert.ok(out.sections[0].text.includes('初始快照内容：顾问编排'))
  assert.ok(!out.sections[0].text.includes('先读取文件再修改'))
  assert.deepEqual(out.contexts, base.contexts)

  // Child agents keep the normal prompt untouched.
  const childRoot = h.makeAgent('root-rp-child', { isRoot: false, root: snapRoot })
  const childOut = await handler(base, { agent: childRoot }, async () => base)
  assert.equal(childOut.sections.length, 1)
  assert.equal(childOut.sections[0].name, 'engine-coding')
  assert.equal(childOut.sections[0].text, '先读取文件再修改，然后运行命令。')
})

test('route correction: read-only phrases are fine; write/exec intent is injected as non-user context', async () => {
  const h = makeHarness({ rootId: 'root-rc-1', childId: 'child-rc-1' })
  await h.emit('agent/created', { agent: h.root })
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: '我先看看代码，搜索文件并检查一下这个模块。' }] } },
  })
  assert.equal(h.root.injected.length, 0)

  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 2,
    data: { message: { content: [{ type: 'text', text: '我来修改这个文件，然后运行命令验证。' }] } },
  })
  assert.equal(h.root.injected.length, 1)
  const msg = h.root.injected[0]
  assert.equal(msg.source.kind, 'consultant-route-correction')
  assert.notEqual(msg.source.kind, 'user')
  assert.match(msg.content[0].text, /你没有写文件、修改文件、执行命令或任何本地实操权限/)
  assert.match(msg.content[0].text, /向对应子Agent下达具体的修改\/检查指令/)
  // Injected (not appended) and does not wake or follow up.
  assert.equal(h.root.appends.length, 0)
  assert.equal(h.root.followups.length, 0)
  assert.equal(h.root.steers.length, 0)
})

test('route correction: dispatch calls and sentences mentioning subagents are not flagged', async () => {
  const h = makeHarness({ rootId: 'root-rc-2', childId: 'child-rc-2' })
  await h.emit('agent/created', { agent: h.root })
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 1,
    data: { message: { content: [{ type: 'text', text: '派子Agent去修改文件并检查。' }] } },
  })
  await h.emit('session/event', h.root.session, {
    type: 'assistant/message', seq: 2,
    data: { message: { content: [
      { type: 'text', text: '我来修改这个文件。' },
      { type: 'tool-call', id: 'c1', name: 'subagent', arguments: '{}' },
    ] } },
  })
  assert.equal(h.root.injected.length, 0)
})

test('consultant_subagent_info lists subagent tools, capabilities, progress and summary', async () => {
  const h = makeHarness({ rootId: 'root-si-1', childId: 'child-si-1' })
  await h.emit('agent/created', { agent: h.root })
  await h.emit('agent/created', { agent: h.child })
  await h.emit('subagent/start', {
    id: h.child.id, parentSessionId: h.root.id, provider: 'spawn', runId: 'r1', local: true,
  })
  h.child.events.push(
    { seq: 1, type: 'tool/call', data: { name: 'bash', arguments: '{}' } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正在检查目录结构' }] } } },
  )
  for (const event of h.child.events) await h.emit('session/event', h.child.session, event)

  const output = await h.toolDefs.get('consultant_subagent_info').execute({}, { agent: h.root })
  const items = JSON.parse(output)
  assert.equal(items.length, 1)
  assert.equal(items[0].id, h.child.id)
  assert.equal(items[0].state, 'running')
  assert.ok(Array.isArray(items[0].tools))
  assert.ok(!items[0].tools.includes('subagent'))
  assert.equal(items[0].capabilities.leafOnly, true)
  assert.equal(items[0].progress.lastTool, 'bash')
  assert.match(items[0].progress.lastAssistant, /正在检查目录结构/)

  const filtered = await h.toolDefs.get('consultant_subagent_info').execute({ id: 'missing' }, { agent: h.root })
  assert.match(filtered, /暂无子Agent/)
})

test('notebook pages: kind change keeps old sections, empty pages are skipped, headings in fences stay content', async () => {
  const dir = join(process.env.DSH_HOME, 'consultant')
  rmSync(join(dir, 'notebook.json'), { force: true })
  rmSync(join(dir, 'notebook.md'), { force: true })
  const h = makeHarness({ rootId: 'root-nb-flip', childId: 'child-nb-flip' })
  await h.emit('agent/created', { agent: h.root })

  // Simulate a notebook whose kind flipped to project while the content still
  // lives in novel sections; those pages must not disappear.
  writeFileSync(join(dir, 'notebook.md'), '# 设定\n浮空群岛设定\n')
  const now = '2026-01-02T00:00:00.000Z'
  writeFileSync(join(dir, 'notebook.json'), JSON.stringify({
    version: 1,
    kind: 'project',
    kindScores: { novel: 0, project: 5, general: 0 },
    sections: {
      'project:goal': { id: 'project:goal', kind: 'project', title: '项目目标', content: '', entries: [], updatedAt: now },
      'novel:setting': { id: 'novel:setting', kind: 'novel', title: '设定', content: '浮空群岛设定', entries: [], updatedAt: now },
      'novel:plot': { id: 'novel:plot', kind: 'novel', title: '剧情', content: '', entries: [
        { id: 'e1', role: 'user', label: '用户', text: '主线冲突升级', time: now, source: 'auto' },
      ], updatedAt: now },
    },
    extras: [],
    hashes: [],
    updatedAt: now,
  }))

  let res = makeRes()
  await h.webHandler()(makeReq({ url: '/dsh-consultant/notebook/pages' }), res)
  assert.equal(res.status, 200)
  let data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  assert.equal(data.enabled, true)
  assert.ok(data.pages.some(page => page.sectionId === 'novel:setting' && page.summary.includes('浮空群岛')))
  assert.ok(data.pages.some(page => page.sectionId === 'novel:plot' && page.entries.some(entry => entry.text.includes('主线冲突'))))
  assert.ok(!data.pages.some(page => page.sectionId === 'project:goal'))
  assert.equal(data.totalPages, data.pages.length)
  for (const page of data.pages) {
    assert.ok(String(page.summary || '').trim() || (page.entries || []).length > 0)
  }

  // Markdown headings: leading spaces / h2 work, fenced headings are content.
  const content = [
    '# 项目目标',
    '目标正文',
    '  ## 设定',
    '设定正文',
    '```text',
    '## 人物',
    '围栏里不是标题',
    '```',
  ].join('\n')
  res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/notebook',
    headers: { 'content-type': 'application/json' }, body: { content },
  }), res)
  assert.equal(res.status, 200)
  const nb = JSON.parse(readFileSync(join(dir, 'notebook.json'), 'utf8'))
  assert.ok(nb.sections['project:goal'].content.includes('目标正文'))
  assert.ok(nb.sections['novel:setting'].content.includes('设定正文'))
  assert.ok(nb.sections['novel:setting'].content.includes('## 人物'))
  assert.ok(!String(nb.sections['novel:character'].content || '').includes('围栏里不是标题'))
})

test('notebook pages: empty notebook returns one tip page and large notebook stays under 32KB', async () => {
  const dir = join(process.env.DSH_HOME, 'consultant')
  rmSync(join(dir, 'notebook.json'), { force: true })
  rmSync(join(dir, 'notebook.md'), { force: true })
  const h = makeHarness({ rootId: 'root-nb-size', childId: 'child-nb-size' })
  await h.emit('agent/created', { agent: h.root })

  let res = makeRes()
  await h.webHandler()(makeReq({ url: '/dsh-consultant/notebook/pages' }), res)
  assert.equal(res.status, 200)
  let data = JSON.parse(res.body)
  assert.equal(data.enabled, true)
  assert.equal(data.totalPages, 1)
  assert.equal(data.pages.length, 1)
  assert.match(data.pages[0].summary, /还是空的/)

  // 40 custom sections with several KB each: the response must be trimmed to
  // the dsh-go 32KB bridge budget while every remaining page stays displayable.
  const body = Array.from({ length: 40 }, (_, i) =>
    `## 自定义章节${i}\n${`内容${i}：`}${'很长的段落'.repeat(500)}`).join('\n\n')
  res = makeRes()
  await h.webHandler()(makeReq({
    method: 'POST', url: '/dsh-consultant/notebook',
    headers: { 'content-type': 'application/json' }, body: { content: body },
  }), res)
  assert.equal(res.status, 200)
  res = makeRes()
  await h.webHandler()(makeReq({ url: '/dsh-consultant/notebook/pages' }), res)
  assert.equal(res.status, 200)
  assert.ok(Buffer.byteLength(res.body, 'utf8') <= 32 * 1024)
  data = JSON.parse(res.body)
  assert.ok(data.pages.length >= 1)
  assert.equal(data.totalPages, data.pages.length)
  for (const page of data.pages) {
    assert.ok(String(page.summary || '').trim() || (page.entries || []).length > 0)
  }
})

// ----------------------------------------------------------------------
// End-of-conversation wrapup
// ----------------------------------------------------------------------

async function runWrapupTool(h, args, agent = h.root) {
  const raw = await h.toolDefs.get('consultant_wrapup').execute(args, { agent })
  return JSON.parse(raw)
}

async function startWrapupChild(h, id, { end = false } = {}) {
  const child = h.makeAgent(id, { isRoot: false, root: h.root })
  await h.emit('subagent/start', { id, parentSessionId: h.root.id, provider: 'spawn', runId: `run-${id}`, local: true })
  if (end) {
    await h.emit('subagent/end', { id, parentSessionId: h.root.id, provider: 'spawn', runId: `run-${id}`, local: true })
  }
  return child
}

test('wrapup prompt: fixed format, notebook-first order, explicit question and confirmation-only delete', async () => {
  const h = makeHarness({ rootId: 'root-wp-prompt', childId: 'child-wp-prompt' })
  await h.emit('agent/created', { agent: h.root })
  const text = sectionText(h.root.sections.get('dsh-consultant:root-system'))
  assert.ok(text.includes('【总对话结束收尾检查（必须）】'))
  assert.ok(text.includes('consultant_wrapup({action:"inspect"})'))
  assert.ok(text.includes('顺序不能反：必须先访问记事本，再检查当前子代理'))
  assert.ok(text.includes('【收尾检查】'))
  assert.ok(text.includes('1. 记事本访问：成功/失败，说明：……'))
  assert.ok(text.includes('2. 子代理检查：共 X 个；可删除候选：……；必须保留：……'))
  assert.ok(text.includes('3. 是否删除询问：已询问/无需询问；问题：是否删除子代理？请选择要删除哪些子代理。'))
  assert.ok(text.includes('4. 模型选择：建议删除……；建议保留……；理由：……'))
  assert.ok(text.includes('5. 删除结果：已删除……；未删除/待确认……；失败原因：……'))
  assert.ok(text.includes('6. 结论：本次收尾检查已完成。'))
  assert.ok(text.includes('当前无子代理，无需删除'))
  assert.ok(text.includes('未确认默认不删除并标记“待确认”'))
  assert.ok(text.includes('只有用户明确确认后，才能调用 consultant_wrapup({action:"delete"'))
  assert.ok(text.includes('普通对话的小步骤、中间回复不要触发'))
  // Management tool: allowed for root (no execution gate), denied for children.
  assert.equal(h.getGuard()({ agent: h.root, name: 'consultant_wrapup', arguments: { action: 'inspect' } }), undefined)
  assert.match(h.getGuard()({ agent: h.child, name: 'consultant_wrapup', arguments: { action: 'inspect' } }), /不得调用收尾检查/)
})

test('wrapup inspect: notebook first, no subagents returns the required message', async () => {
  const h = makeHarness({ rootId: 'root-wp-none', childId: 'child-wp-none' })
  await h.emit('agent/created', { agent: h.root })
  const res = await runWrapupTool(h, { action: 'inspect' })
  assert.equal(res.ok, true)
  assert.deepEqual(res.checkOrder, ['notebook_read', 'subagent_check'])
  assert.equal(res.notebook.available, true)
  assert.equal(res.notebook.enabled, true)
  assert.equal(typeof res.notebook.chars, 'number')
  assert.deepEqual(res.subagents, [])
  assert.equal(res.noSubagents, true)
  assert.equal(res.noSubagentsMessage, '当前无子代理，无需删除')
  assert.equal(res.total, 0)
  assert.deepEqual(res.candidates, [])
  assert.equal(res.token, null)
  assert.equal(res.question, '是否删除子代理？请选择要删除哪些子代理。')
  assert.equal(res.modelSelection.note.includes('等待用户确认'), true)
})

test('wrapup inspect: notebook failure is reported, then subagents are classified', async () => {
  const nbPath = join(process.env.DSH_HOME, 'consultant', 'notebook.md')
  rmSync(nbPath, { force: true })
  mkdirSync(nbPath, { recursive: true })
  try {
    const h = makeHarness({ rootId: 'root-wp-order', childId: 'child-wp-order' })
    await h.emit('agent/created', { agent: h.root })
    await startWrapupChild(h, 'wp-run')
    await startWrapupChild(h, 'wp-done', { end: true })
    const res = await runWrapupTool(h, { action: 'inspect' })
    assert.equal(res.ok, true)
    assert.equal(res.notebook.available, false)
    assert.ok(res.notebook.error)
    // Notebook failure never skips the subagent check, and the order is fixed.
    assert.deepEqual(res.checkOrder, ['notebook_read', 'subagent_check'])
    assert.equal(res.subagentCheck.ok, true)
    assert.equal(res.subagentCheck.count, 2)
    const running = res.subagents.find(item => item.id === 'wp-run')
    const done = res.subagents.find(item => item.id === 'wp-done')
    assert.ok(running && done)
    for (const item of res.subagents) {
      for (const key of ['id', 'name', 'purpose', 'status', 'lastUsedAt', 'referenced', 'completed', 'deletable', 'reason']) {
        assert.ok(key in item, `wrapup item missing ${key}`)
      }
    }
    assert.equal(running.status, 'running')
    assert.equal(running.completed, false)
    assert.equal(running.deletable, false)
    assert.equal(running.referenced, true)
    assert.match(running.reason, /运行/)
    assert.equal(done.completed, true)
    assert.equal(done.deletable, true)
    assert.equal(done.referenced, false)
    assert.deepEqual(res.candidateIds, ['wp-done'])
    assert.deepEqual(res.keepIds, ['wp-run'])
    assert.ok(res.token)
    assert.equal(res.pending.status, 'pending')
    assert.equal(res.pending.token, res.token)
  } finally {
    rmSync(nbPath, { recursive: true, force: true })
    writeFileSync(nbPath, '')
  }
})

test('wrapup inspect: recent root messages referencing a child keep it out of candidates', async () => {
  const h = makeHarness({ rootId: 'root-wp-ref', childId: 'child-wp-ref' })
  await h.emit('agent/created', { agent: h.root })
  await startWrapupChild(h, 'wp-ref-child', { end: true })
  h.root.events.push({
    seq: 1,
    type: 'user/message',
    data: { content: [{ type: 'text', text: '请继续检查 wp-ref-child 的产出。' }] },
  })
  const res = await runWrapupTool(h, { action: 'inspect' })
  assert.equal(res.subagents.length, 1)
  const item = res.subagents[0]
  assert.equal(item.referenced, true)
  assert.equal(item.completed, true)
  assert.equal(item.deletable, false)
  assert.match(item.reason, /引用/)
  assert.deepEqual(res.candidateIds, [])
  assert.equal(res.token, null)
  assert.equal(res.noSubagents, false)
  // Clearing the reference lets a fresh inspection propose it as a candidate.
  h.root.events.length = 0
  const fresh = await runWrapupTool(h, { action: 'inspect' })
  assert.deepEqual(fresh.candidateIds, ['wp-ref-child'])
  assert.ok(fresh.token)
})

test('wrapup delete: unconfirmed or invalid token deletes nothing', async () => {
  const h = makeHarness({ rootId: 'root-wp-gate', childId: 'child-wp-gate' })
  await h.emit('agent/created', { agent: h.root })
  await startWrapupChild(h, 'wp-gate-child', { end: true })
  const inspected = await runWrapupTool(h, { action: 'inspect' })
  assert.deepEqual(inspected.candidateIds, ['wp-gate-child'])
  const token = inspected.token

  const unconfirmed = await runWrapupTool(h, { action: 'delete', token, ids: ['wp-gate-child'] })
  assert.equal(unconfirmed.deleted.length, 0)
  assert.equal(unconfirmed.status, 'pending')
  assert.equal(unconfirmed.reason.includes('未执行'), true)
  assert.equal(unconfirmed.pending[0].id, 'wp-gate-child')

  const wrongToken = await runWrapupTool(h, { action: 'delete', token: 'wrong', ids: ['wp-gate-child'], confirmed: true })
  assert.equal(wrongToken.deleted.length, 0)
  assert.equal(wrongToken.status, 'rejected')
  assert.match(wrongToken.reason, /token/)

  const outside = await runWrapupTool(h, { action: 'delete', token, ids: ['not-a-candidate'], confirmed: true })
  assert.equal(outside.deleted.length, 0)
  assert.equal(outside.status, 'rejected')
  assert.match(outside.reason, /子集校验失败/)

  const registry = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'consultant', 'subagent-registry.json'), 'utf8'))
  assert.ok(registry.children['wp-gate-child'])
})

test('wrapup delete: confirmed ids only, registry removal, archiveSession, idempotency and pending remainder', async () => {
  const h = makeHarness({ rootId: 'root-wp-del', childId: 'child-wp-del' })
  await h.emit('agent/created', { agent: h.root })
  await startWrapupChild(h, 'wp-del-a', { end: true })
  await startWrapupChild(h, 'wp-del-b', { end: true })
  const archived = []
  h.ctx.services.workspaceRegistry = {
    async archiveSession(id, options) {
      archived.push({ id, options })
    },
  }
  const inspected = await runWrapupTool(h, { action: 'inspect' })
  assert.deepEqual(inspected.candidateIds.sort(), ['wp-del-a', 'wp-del-b'])
  const token = inspected.token
  const stateFile = join(process.env.DSH_HOME, 'consultant', 'state.json')
  let saved = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(saved.sessions['root-wp-del'].wrapup.token, token)
  assert.equal(saved.sessions['root-wp-del'].wrapup.status, 'pending')
  assert.deepEqual(saved.sessions['root-wp-del'].wrapup.candidateIds.sort(), ['wp-del-a', 'wp-del-b'])

  const deleted = await runWrapupTool(h, { action: 'delete', token, ids: ['wp-del-a'], confirmed: true })
  assert.equal(deleted.ok, true)
  assert.deepEqual(deleted.deleted.map(item => item.id), ['wp-del-a'])
  assert.equal(deleted.deleted[0].registryRemoved, true)
  assert.equal(deleted.deleted[0].archived, true)
  assert.deepEqual(archived, [{ id: 'wp-del-a', options: { stopActivity: true } }])
  assert.equal(deleted.status, 'pending')
  assert.deepEqual(deleted.pending.map(item => item.id), ['wp-del-b'])
  let registry = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'consultant', 'subagent-registry.json'), 'utf8'))
  assert.ok(!registry.children['wp-del-a'])
  assert.ok(registry.children['wp-del-b'])
  saved = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.deepEqual(saved.sessions['root-wp-del'].wrapup.candidateIds, ['wp-del-b'])
  assert.deepEqual(saved.sessions['root-wp-del'].wrapup.deletedIds, ['wp-del-a'])

  // Repeating the same request is idempotent and never archives twice.
  const again = await runWrapupTool(h, { action: 'delete', token, ids: ['wp-del-a'], confirmed: true })
  assert.equal(again.ok, true)
  assert.deepEqual(again.alreadyDeleted.map(item => item.id), ['wp-del-a'])
  assert.equal(archived.length, 1)

  const rest = await runWrapupTool(h, { action: 'delete', token, ids: ['wp-del-b'], confirmed: true })
  assert.deepEqual(rest.deleted.map(item => item.id), ['wp-del-b'])
  assert.equal(rest.status, 'completed')
  assert.deepEqual(rest.pending, [])
  registry = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'consultant', 'subagent-registry.json'), 'utf8'))
  assert.ok(!registry.children['wp-del-b'])

  // A later inspection reports no subagents and the deleted ones never come back.
  const after = await runWrapupTool(h, { action: 'inspect' })
  assert.equal(after.noSubagents, true)
  assert.equal(after.noSubagentsMessage, '当前无子代理，无需删除')
})

test('wrapup delete: runtime reference/state failure is truthful and keeps the child', async () => {
  const h = makeHarness({ rootId: 'root-wp-fail', childId: 'child-wp-fail' })
  await h.emit('agent/created', { agent: h.root })
  await startWrapupChild(h, 'wp-fail-a', { end: true })
  const inspected = await runWrapupTool(h, { action: 'inspect' })
  const token = inspected.token
  // The child becomes referenced after inspection but before confirmation.
  h.root.events.push({
    seq: 1,
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'wp-fail-a 的结果仍需要保留。' }] } },
  })
  let archivedCalls = 0
  h.ctx.services.workspaceRegistry = {
    async archiveSession() { archivedCalls++ },
  }
  const res = await runWrapupTool(h, { action: 'delete', token, ids: ['wp-fail-a'], confirmed: true })
  assert.equal(res.deleted.length, 0)
  assert.equal(res.failed.length, 1)
  assert.match(res.failed[0].reason, /引用/)
  assert.equal(res.kept.length, 1)
  assert.equal(res.status, 'pending')
  assert.equal(archivedCalls, 0)
  const registry = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'consultant', 'subagent-registry.json'), 'utf8'))
  assert.ok(registry.children['wp-fail-a'])
})

test('wrapup delete: archiveSession failure is recorded, plugin registry removal still reported', async () => {
  const h = makeHarness({ rootId: 'root-wp-arch', childId: 'child-wp-arch' })
  await h.emit('agent/created', { agent: h.root })
  await startWrapupChild(h, 'wp-arch-a', { end: true })
  h.ctx.services.workspaceRegistry = {
    async archiveSession() {
      throw new Error('archive boom')
    },
  }
  const inspected = await runWrapupTool(h, { action: 'inspect' })
  const res = await runWrapupTool(h, { action: 'delete', token: inspected.token, ids: ['wp-arch-a'], confirmed: true })
  assert.deepEqual(res.deleted.map(item => item.id), ['wp-arch-a'])
  assert.equal(res.deleted[0].registryRemoved, true)
  assert.equal(res.deleted[0].archived, false)
  assert.match(res.deleted[0].archiveError, /archive boom/)
  assert.match(res.deleted[0].note, /归档失败/)
  assert.equal(res.status, 'completed')
  const registry = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'consultant', 'subagent-registry.json'), 'utf8'))
  assert.ok(!registry.children['wp-arch-a'])
})

// ---------------------------------------------------------------------------
// Persistent agent pool / reuse dispatch (Q1)
// ---------------------------------------------------------------------------

function readPoolFile() {
  return JSON.parse(readFileSync(join(process.env.DSH_HOME, 'consultant', 'agent-registry.json'), 'utf8'))
}

test('agent pool: create once, reuse idle child, list, create_new, explicit target, busy/stopped, terminate, lifecycle cleanup', async () => {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-consultant-pool-'))
  try {
    const h = makeHarness({ rootId: 'root-pool-1', childId: 'child-pool-1' })
    await h.emit('agent/created', { agent: h.root })
    const subDef = h.root.__scopedTools.get('subagent')
    const listDef = h.root.__scopedTools.get('list_agents')
    const termDef = h.root.__scopedTools.get('terminate_agent')
    assert.ok(subDef, 'root scope must shadow subagent')
    assert.ok(listDef, 'root scope must shadow list_agents')
    assert.ok(termDef, 'root scope must register terminate_agent')
    assert.ok(subDef.parameters.properties.target_agent_id)
    assert.ok(subDef.parameters.properties.create_new)
    assert.match(subDef.description, /派发前先调用 list_agents/)
    assert.match(subDef.description, /target_agent_id/)
    assert.match(subDef.description, /create_new=true/)
    const exec = { agent: h.root, signal: new AbortController().signal }

    // 1) First related task: no idle child yet -> new child through the
    // captured engine definition.
    const first = await subDef.execute({
      name: 'worker-ui',
      description: '子任务ID: W1 界面改造',
      prompt: '子任务ID: W1\n修改界面样式与页面组件',
    }, exec)
    assert.equal(first.reused, false)
    assert.equal(first.name, 'worker-ui')
    assert.equal(first.agent_id, 'sess-worker-ui')
    assert.equal(h.originalSubagentCalls.length, 1)
    assert.equal(h.sendMessageCalls.length, 0)
    let pool = readPoolFile()
    assert.equal(Object.keys(pool.agents).length, 1)
    assert.equal(pool.agents['sess-worker-ui'].status, 'busy')
    assert.equal(pool.agents['sess-worker-ui'].role, 'ui')
    assert.ok(pool.agents['sess-worker-ui'].capabilities.includes('ui'))
    assert.equal(pool.agents['sess-worker-ui'].last_subtask_id, 'W1')

    // start/end lifecycle: busy -> idle, summary kept.
    const start1 = { id: 'sess-worker-ui', parentSessionId: 'root-pool-1', provider: 'spawn', runId: 'r1', local: true }
    await h.emit('subagent/start', start1)
    pool = readPoolFile()
    assert.equal(pool.agents['sess-worker-ui'].status, 'busy')
    await h.emit('subagent/end', { ...start1, stopReason: 'completed' })
    pool = readPoolFile()
    assert.equal(pool.agents['sess-worker-ui'].status, 'idle')
    assert.match(pool.agents['sess-worker-ui'].last_summary, /干了什么/)
    assert.equal(pool.agents['sess-worker-ui'].last_subtask_id, 'W1')
    assert.equal(pool.agents['sess-worker-ui'].session_id, 'sess-worker-ui')

    // list_agents exposes reusable + summary + last_subtask_id + capacity.
    const listed = await listDef.execute({}, exec)
    assert.equal(listed.limit, 10)
    assert.equal(listed.running, 0)
    const row = listed.agents.find(item => item.agent_id === 'sess-worker-ui')
    assert.ok(row)
    assert.equal(row.status, 'idle')
    assert.equal(row.reusable, true)
    assert.equal(row.last_subtask_id, 'W1')
    assert.match(row.last_summary, /干了什么/)
    assert.equal(row.session_id, 'sess-worker-ui')
    assert.equal(row.role, 'ui')
    const listRender = listDef.output.render({}, listed)[0].text
    assert.match(listRender, /Subagent capacity: running=0, limit=10/)
    assert.match(listRender, /reusable=true/)
    assert.match(listRender, /worker-ui/)

    // 2) Second related task without target/create_new: auto-match + sendMessage.
    const second = await subDef.execute({
      name: 'worker-ui-2',
      description: '子任务ID: W2 界面补齐',
      prompt: '子任务ID: W2\n继续调整界面样式和页面组件',
    }, exec)
    assert.equal(second.reused, true)
    assert.equal(second.agent_id, 'sess-worker-ui')
    assert.equal(second.name, 'worker-ui')
    assert.equal(second.subtask_id, 'W2')
    assert.equal(h.originalSubagentCalls.length, 1, 'reuse must not spawn a new child')
    assert.equal(h.sendMessageCalls.length, 1)
    assert.equal(h.sendMessageCalls[0].targetId, 'sess-worker-ui')
    assert.equal(h.sendMessageCalls[0].sender, h.root)
    assert.match(h.sendMessageCalls[0].content[0].text, /W2/)
    pool = readPoolFile()
    assert.equal(Object.keys(pool.agents).length, 1, 'pool entries must not grow on reuse')
    assert.equal(pool.agents['sess-worker-ui'].status, 'busy')
    assert.equal(pool.agents['sess-worker-ui'].last_subtask_id, 'W2')
    const subRender = subDef.output.render({}, second)[0].text
    assert.match(subRender, /reused subagent worker-ui \(agent_id sess-worker-ui\)/)

    // busy entries reject explicit reuse (never silently create).
    const originalCallsBeforeBusy = h.originalSubagentCalls.length
    await assert.rejects(() => subDef.execute({
      description: '子任务ID: W2 继续', prompt: '子任务ID: W2\n继续',
      target_agent_id: 'sess-worker-ui',
    }, exec), /status=busy|不是 idle/)
    assert.equal(h.originalSubagentCalls.length, originalCallsBeforeBusy)

    // end -> idle again
    await h.emit('subagent/end', { ...start1, runId: 'r2', stopReason: 'completed' })
    assert.equal(readPoolFile().agents['sess-worker-ui'].status, 'idle')

    // 3) create_new=true makes a second child even though an idle match exists.
    const third = await subDef.execute({
      name: 'worker-test',
      description: '子任务ID: W3 测试',
      prompt: '子任务ID: W3\n编写测试用例并运行验证',
      create_new: true,
    }, exec)
    assert.equal(third.reused, false)
    assert.equal(third.agent_id, 'sess-worker-test')
    assert.equal(h.originalSubagentCalls.length, 2)
    pool = readPoolFile()
    assert.equal(Object.keys(pool.agents).length, 2)
    assert.equal(pool.agents['sess-worker-test'].role, 'test')
    const start3 = { id: 'sess-worker-test', parentSessionId: 'root-pool-1', provider: 'spawn', runId: 'r3', local: true }
    await h.emit('subagent/start', start3)
    await h.emit('subagent/end', { ...start3, stopReason: 'completed' })
    assert.equal(readPoolFile().agents['sess-worker-test'].status, 'idle')

    // 4) Explicit target_agent_id reuses that exact idle child.
    const fourth = await subDef.execute({
      name: 'anything',
      description: '子任务ID: W4 界面收尾',
      prompt: '子任务ID: W4\n界面 ui 收尾检查',
      target_agent_id: 'sess-worker-ui',
    }, exec)
    assert.equal(fourth.reused, true)
    assert.equal(fourth.agent_id, 'sess-worker-ui')
    assert.equal(h.sendMessageCalls.length, 2)
    assert.equal(h.sendMessageCalls[1].targetId, 'sess-worker-ui')
    assert.equal(h.originalSubagentCalls.length, 2)
    await h.emit('subagent/end', { ...start1, runId: 'r4', stopReason: 'completed' })

    // 5) terminate_agent marks stopped and keeps the record; stopped is not reusable.
    const terminated = await termDef.execute({ agent_id: 'sess-worker-test' }, exec)
    assert.equal(terminated.ok, true)
    assert.equal(terminated.status, 'stopped')
    pool = readPoolFile()
    assert.equal(pool.agents['sess-worker-test'].status, 'stopped')
    assert.ok(pool.agents['sess-worker-test'], 'terminate keeps the pool record')
    await assert.rejects(() => subDef.execute({
      name: 'x', description: '子任务ID: W5 测试', prompt: '子任务ID: W5\n测试',
      target_agent_id: 'sess-worker-test',
    }, exec), /stopped/)
    // A later normal end must not flip a terminated child back to idle.
    await h.emit('subagent/end', { ...start3, runId: 'r5', stopReason: 'completed' })
    assert.equal(readPoolFile().agents['sess-worker-test'].status, 'stopped')
    const listedStopped = await listDef.execute({}, exec)
    const stoppedRow = listedStopped.agents.find(item => item.agent_id === 'sess-worker-test')
    assert.equal(stoppedRow.reusable, false)
    assert.equal(stoppedRow.status, 'stopped')

    // Unknown target: clear error, no silent create.
    const callsBeforeMissing = h.originalSubagentCalls.length
    await assert.rejects(() => subDef.execute({
      description: '子任务ID: W5 未知', prompt: '子任务ID: W5\n做点什么',
      target_agent_id: 'missing-agent-id',
    }, exec), /未找到 target_agent_id=missing-agent-id/)
    assert.equal(h.originalSubagentCalls.length, callsBeforeMissing)

    // 6) Lifecycle cleanup releases the per-root override disposers.
    assert.ok(h.root.__scopedTools.has('subagent'))
    for (const dispose of h.restores) await dispose()
    assert.equal(h.root.__scopedTools?.has('subagent') ?? false, false)
    assert.equal(h.root.__scopedTools?.has('list_agents') ?? false, false)
    assert.equal(h.root.__scopedTools?.has('terminate_agent') ?? false, false)
    assert.ok((h.root.__scopedToolDisposals || 0) >= 3)
  } finally {
    process.env.DSH_HOME = previousHome
  }
})

test('agent pool: new plan W3/I1 dispatches, old invalid id repeat stays blocked, failure memory cleared by new plan', async () => {
  const h = makeHarness({ rootId: 'root-tp-pool', childId: 'child-tp-pool' })
  await h.emit('agent/created', { agent: h.root })
  await authorizeRoot(h)
  const guard = h.getGuard()
  const dispatch = (args) => guard({ agent: h.root, name: 'subagent', arguments: args })
  const capture = async (seq, plan) => {
    await h.emit('session/event', h.root.session, {
      type: 'assistant/message', seq,
      data: { message: { content: [{ type: 'text', text: `<<<TASK_PLAN\n${JSON.stringify(plan)}\nTASK_PLAN>>>` }] } },
    })
  }
  await capture(1, taskPlanW())

  const w3 = {
    name: 'installer', description: '子任务ID: W3 安装收尾',
    prompt: '子任务ID: W3\n执行安装收尾并验证。',
  }
  const invalidFirst = dispatch(w3)
  assert.match(invalidFirst, /\[MISSING_SUBTASK_ID\]/)
  assert.match(invalidFirst, /当前可用子任务ID：W1, W2/)
  assert.match(invalidFirst, /本次使用的无效子任务ID：W3/)
  assert.match(invalidFirst, /新的完整 TASK_PLAN 追加任务/)
  assert.match(invalidFirst, /不要原样或近似重试/)

  const invalidRepeat = dispatch({
    name: 'installer-2', description: '子任务ID: W3 安装收尾（再次）',
    prompt: '子任务ID: W3\n换一种说法再执行安装和验证。',
  })
  assert.match(invalidRepeat, /\[REPEATED_SUBTASK_ID\]/)
  assert.match(invalidRepeat, /当前可用子任务ID：W1, W2/)
  assert.match(invalidRepeat, /本次无效子任务ID：W3/)
  assert.match(invalidRepeat, /新的完整 TASK_PLAN 追加任务/)
  assert.match(invalidRepeat, /不要原样或近似重试/)

  // New plan appends both W3 and I1; capturing it clears the failure memory.
  const newPlan = taskPlanWI()
  newPlan.subtasks.push({
    id: 'W3', title: '安装收尾', input: 'profile web', action: '执行安装并核对 profile 配置',
    output: '安装报告', acceptance: '插件与 bundles 正常', depends_on: ['W2'], parallelizable: false,
  })
  await capture(2, newPlan)
  assert.equal(dispatch({ name: 'installer-3', description: '子任务ID: W3 新版', prompt: '子任务ID: W3\n按新计划安装。' }), undefined)
  assert.equal(dispatch({ name: 'wrap-1', description: '子任务ID: I1 收尾', prompt: '子任务ID: I1\n按新计划收尾。' }), undefined)
})

test('agent pool prompt: protocol + prompt.md carry reuse/pool rules and hide subagent_fork', async () => {
  const h = makeHarness({ rootId: 'root-pool-prompt', childId: 'child-pool-prompt' })
  await h.emit('agent/created', { agent: h.root })
  const rootText = sectionText(h.root.sections.get('dsh-consultant:root-system'))
  for (const sentence of [
    '你是编排者，不是一次性派发器。',
    '派发子任务前先调用 list_agents 查看空闲可复用子Agent',
    '必须通过 target_agent_id 复用/续派，禁止每个任务都新建',
    '只有无合适空闲Agent或并行隔离任务才 create_new=true 新建',
    '子Agent完成后会回到 idle 并保留上下文；后续相关任务优先唤醒同一子Agent，保持上下文连续',
    '新修改/新意见视为新任务，先更新 TASK_PLAN 获取真实子任务ID，再派发；不得编造ID',
    '终止用 terminate_agent',
  ]) {
    const needle = sentence === '终止用 terminate_agent' ? 'terminate_agent' : sentence
    assert.ok(rootText.includes(needle), `root prompt missing: ${sentence}`)
  }
  assert.ok(!rootText.includes('subagent_fork'))
  const mirrorPath = join(process.env.DSH_HOME, 'consultant', 'prompt.md')
  const mirror = readFileSync(mirrorPath, 'utf8')
  assert.ok(mirror.includes('你是编排者，不是一次性派发器。'))
  assert.ok(mirror.includes('target_agent_id'))
  assert.ok(mirror.includes('terminate_agent'))
  assert.ok(!mirror.includes('subagent_fork'))
})
