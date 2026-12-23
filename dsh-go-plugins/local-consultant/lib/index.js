// 顾问（local-consultant）：dsh-go 原生插件。
// 在手机 App 聊天顶栏放一个「顾问」按钮，面板读取宿主 dsh-consultant 插件的
// HTTP 路由（http://127.0.0.1:3080/dsh-consultant/*），不改动引擎本身。
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'local-consultant'

const PANEL = 'consultant'
const PREFIX = '/dsh-consultant'
const DEFAULT_ORIGIN = 'http://127.0.0.1:3080'
const POLL_MS = 4000
const TRANSCRIPT_LIMIT = 20
const TRANSCRIPT_MAX_CHARS = 800
const TRANSCRIPT_MAX_BYTES = 4500
const NOTEBOOK_MAX_CHARS = 12000
const NOTEBOOK_MAX_BYTES = 5500
const SUBAGENT_OPTIONS_MAX = 20
const PLACEHOLDER_CHILD = '__none__'
const FALLBACK_EFFORTS = ['off', 'low', 'high', 'max']
const EFFORT_LABELS = {
  off: '不思考',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很强',
  max: '强思考',
}

// 记住每个对话面板当前选中的子Agent（按 scope.sessionId）。
const selections = new Map()

function localeEn(caps) {
  return String(caps?.locale || '').toLowerCase().startsWith('en')
}

function msgOf(error) {
  return error && error.message ? error.message : String(error)
}

function clipChars(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function clipToast(text) {
  return String(text ?? '').replace(/\s+/g, ' ').slice(0, 40)
}

/** Clip by UTF-8 bytes so the panel data stays inside the bridge's limits. */
function clipBytes(text, maxBytes) {
  const value = String(text ?? '')
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { text: value, truncated: false }
  let out = ''
  let used = 0
  for (const ch of value) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > maxBytes - 3) break
    out += ch
    used += size
  }
  return { text: `${out}…`, truncated: true }
}

function hostOrigin(ctx) {
  try {
    const webServer = ctx.get('webServer')
    if (webServer && typeof webServer.getOrigin === 'function') {
      const origin = webServer.getOrigin()
      if (typeof origin === 'string' && /^https?:\/\//.test(origin)) return origin.replace(/\/+$/, '')
    }
    if (webServer && webServer.port) return `http://127.0.0.1:${webServer.port}`
  } catch {
    /* fall through */
  }
  return DEFAULT_ORIGIN
}

async function requestJson(ctx, path, { method = 'GET', body, signal, timeoutMs = 8000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const abort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', abort, { once: true })
  }
  try {
    const res = await fetch(hostOrigin(ctx) + PREFIX + path, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    let data = null
    try {
      data = await res.json()
    } catch {
      data = null
    }
    if (!res.ok || (data && data.ok === false)) {
      throw new Error((data && data.message) || `请求失败（${res.status}）`)
    }
    return data || {}
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', abort)
  }
}

function inspectIsChild(ctx, sessionId) {
  try {
    const agent = ctx.get('agents')?.get?.(sessionId)
    if (agent) {
      const subagents = ctx.get('subagents')
      if (subagents && typeof subagents.rootOf === 'function') {
        const root = subagents.rootOf(agent)
        if (root) return root !== agent
      }
      const events = agent.session?.snapshotEvents?.() || []
      return events.some((event) => event?.type === 'subagent/descriptor')
    }
  } catch {
    /* fall through to the persisted registry */
  }
  // A cold child session has no live Agent; the host plugin's registry still
  // knows it is a subagent.
  try {
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
    const registry = JSON.parse(readFileSync(join(home, 'consultant', 'subagent-registry.json'), 'utf8'))
    return Boolean(registry?.children?.[sessionId])
  } catch {
    return false
  }
}

function effortOptions(list) {
  const source = Array.isArray(list) && list.length > 0
    ? list
    : FALLBACK_EFFORTS.map((id) => ({ id, label: EFFORT_LABELS[id] || id }))
  const out = []
  for (const item of source) {
    const id = String(typeof item === 'string' ? item : item?.id || '')
    if (!id) continue
    const label = String(typeof item === 'string'
      ? (EFFORT_LABELS[item] || item)
      : (item?.label || EFFORT_LABELS[id] || id))
    out.push({ label, value: id })
  }
  return out
}

function subagentOptionsFor(list, en) {
  if (!Array.isArray(list) || list.length === 0) {
    return [{ label: en ? 'No subagents' : '暂无子Agent', value: PLACEHOLDER_CHILD }]
  }
  return list.slice(0, SUBAGENT_OPTIONS_MAX).map((item) => {
    const stateLabel = item.state === 'running'
      ? (en ? 'running' : '运行中')
      : (en ? 'done' : '已完成')
    const name = clipChars(String(item.name || item.id || '子Agent'), 24)
    return { label: `${name} · ${stateLabel}`, value: String(item.id) }
  })
}

function buildTranscript(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [{ title: '暂无对话', subtitle: '还没有可显示的对话记录' }]
  }
  const items = []
  let used = 0
  const recent = messages.slice(-TRANSCRIPT_LIMIT).reverse()
  for (const message of recent) {
    if (items.length >= TRANSCRIPT_LIMIT) break
    const title = message?.role === 'main' || message?.label === '主AI' ? '主AI' : '子Agent'
    const clipped = clipChars(String(message?.text || ''), TRANSCRIPT_MAX_CHARS)
    const overhead = Buffer.byteLength(title, 'utf8') + 36
    const remaining = TRANSCRIPT_MAX_BYTES - used - overhead
    if (remaining < 40) break
    const { text } = clipBytes(clipped, remaining)
    items.push({ title, subtitle: text })
    used += overhead + Buffer.byteLength(text, 'utf8')
  }
  return items.reverse()
}

function clipNotebook(content) {
  const raw = String(content ?? '')
  let { text, truncated } = clipBytes(raw, NOTEBOOK_MAX_BYTES)
  if (text.length > NOTEBOOK_MAX_CHARS) {
    text = text.slice(0, NOTEBOOK_MAX_CHARS)
    truncated = true
  }
  return { text: raw.trim() ? text : '', truncated: raw.trim() ? truncated : false }
}

function modeActionsFor(authorized, en, notebookEnabled = true) {
  return [
    { label: en ? 'Toggle mode' : '切换模式', action: 'toggleMode' },
    authorized
      ? { label: en ? 'Revoke' : '撤回执行', action: 'revoke' }
      : { label: en ? 'Confirm run' : '确认执行', action: 'authorize', style: 'primary' },
    { label: notebookEnabled ? (en ? 'Notebook: on' : '记事本：开') : (en ? 'Notebook: off' : '记事本：关'), action: 'toggleNotebook' },
    { label: en ? 'Refresh' : '刷新', action: 'refresh' },
  ]
}

function optionValue(event) {
  const raw = event?.value
  if (typeof raw === 'string') return raw
  if (raw && typeof raw === 'object' && typeof raw.value === 'string') return raw.value
  return ''
}

async function buildData(ctx, sessionId, { signal, en = false } = {}) {
  const notes = []
  const [stateRes, notebookRes, subagentsRes] = await Promise.allSettled([
    requestJson(ctx, `/state?sessionId=${encodeURIComponent(sessionId)}`, { signal }),
    requestJson(ctx, '/notebook', { signal }),
    requestJson(ctx, `/subagents?sessionId=${encodeURIComponent(sessionId)}`, { signal }),
  ])
  let state = null
  if (stateRes.status === 'fulfilled') state = stateRes.value
  else notes.push(`读取状态失败：${msgOf(stateRes.reason)}`)
  let notebookRaw = ''
  if (notebookRes.status === 'fulfilled') notebookRaw = String(notebookRes.value?.content || '')
  else notes.push(`读取记事本失败：${msgOf(notebookRes.reason)}`)
  let subagents = []
  if (subagentsRes.status === 'fulfilled') {
    subagents = Array.isArray(subagentsRes.value?.subagents) ? subagentsRes.value.subagents : []
  } else {
    notes.push(`读取子Agent失败：${msgOf(subagentsRes.reason)}`)
  }

  const isChild = state ? Boolean(state.isChild) : inspectIsChild(ctx, sessionId)
  const authorized = Boolean(state?.authorized)
  const modeOn = state ? Boolean(state.consultantMode) : false
  const notebookEnabled = state ? state.notebookEnabled !== false : true

  let selected = ''
  if (!isChild) {
    const saved = selections.get(sessionId) || ''
    selected = subagents.some((item) => item.id === saved) ? saved : (subagents[0]?.id || '')
    if (selected) {
      selections.set(sessionId, selected)
      if (selections.size > 200) {
        const first = selections.keys().next().value
        selections.delete(first)
      }
    } else {
      selections.delete(sessionId)
    }
  }

  const targetChild = isChild ? sessionId : selected
  let messages = []
  if (targetChild) {
    try {
      const res = await requestJson(
        ctx,
        `/transcript?sessionId=${encodeURIComponent(targetChild)}&limit=${TRANSCRIPT_LIMIT}`,
        { signal },
      )
      messages = Array.isArray(res?.messages) ? res.messages : []
    } catch (error) {
      notes.push(`读取对话失败：${msgOf(error)}`)
    }
  }

  const notebookInfo = clipNotebook(notebookRaw)
  const notebookTitle = en
    ? `Notebook (${notebookRaw.length} chars)`
    : `记事本（${notebookRaw.length} 字）`
  const notebook = notebookInfo.text || '（记事本为空）'
  const notebookNote = notebookInfo.truncated
    ? (en ? 'Truncated; open the web notebook for the full text' : '已截断，完整内容请到网页端记事本查看')
    : ''

  const statusLine = isChild
    ? (en ? 'Subagent session · read-only view' : '子Agent 会话 · 只读查看（设置请在主会话调整）')
    : (en ? `Main AI session · ${subagents.length} subagent(s)` : `主AI 会话 · 子Agent ${subagents.length} 个`)
  const modeLine = en
    ? `Consultant mode: ${modeOn ? 'on' : 'off'}`
    : `顾问模式：${modeOn ? '开启' : '关闭'}`
  const authLine = en
    ? `Run authorization: ${authorized ? 'confirmed' : 'not confirmed'}`
    : `执行授权：${authorized ? '已确认，主AI可指挥子Agent执行' : '未确认，主AI仅构思'}`
  const notebookLine = en
    ? `Notebook: ${notebookEnabled ? 'on' : 'off (auto check / auto classify paused)'}`
    : `记事本：${notebookEnabled ? '开启' : '已关闭（不自动检查、不自动归类）'}`

  const effortList = state?.effortOptions
  return {
    isChild,
    statusLine,
    modeLine,
    authLine,
    notebookLine,
    notebookEnabled,
    mainTitle: en ? 'Main AI thinking effort' : '主AI思考强度',
    subTitle: en ? 'Subagent thinking effort' : '子Agent思考强度',
    mainEffort: String(state?.mainEffort || 'high'),
    subEffort: String(state?.subEffort || 'high'),
    mainOptions: isChild ? [] : effortOptions(effortList),
    subOptions: isChild ? [] : effortOptions(effortList),
    modeActions: isChild ? [] : modeActionsFor(authorized, en, notebookEnabled),
    note: clipChars(notes.join('；'), 300),
    notebookTitle,
    notebook,
    notebookNote,
    subagentTitle: isChild
      ? (en ? 'This subagent conversation' : '本子Agent对话（主AI / 子Agent）')
      : (en ? `Subagents (${subagents.length})` : `子Agent（${subagents.length} 个）`),
    subagentOptions: isChild ? [] : subagentOptionsFor(subagents, en),
    selectedChild: selected,
    transcript: buildTranscript(messages),
  }
}

function deferred(label, work) {
  return {
    pending: { label, timeoutMs: 15000 },
    result: async (signal) => {
      try {
        return await work(signal)
      } catch (error) {
        return { toast: clipToast(`操作失败：${msgOf(error)}`) }
      }
    },
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.panel(PANEL, {
      view: (scope, caps) => {
        const en = localeEn(caps)
        const title = en ? 'Consultant' : '顾问'
        const sessionId = scope?.sessionId
        if (!sessionId) {
          return {
            type: 'stack',
            title,
            children: [{ type: 'text', text: en ? 'Open a chat first' : '请先进入一个对话', tone: 'muted' }],
          }
        }
        const child = inspectIsChild(ctx, sessionId)
        const text = (key, tone) => ({ type: 'text', text: { $: `data.${key}` }, ...(tone ? { tone } : {}) })
        if (child) {
          return {
            type: 'stack',
            title,
            children: [
              text('statusLine'),
              text('note', 'muted'),
              text('notebookTitle'),
              text('notebook'),
              text('notebookNote', 'muted'),
              text('subagentTitle'),
              { type: 'list', items: { $: 'data.transcript' } },
            ],
          }
        }
        return {
          type: 'stack',
          title,
          children: [
            text('statusLine'),
            text('modeLine'),
            text('authLine', 'muted'),
            text('notebookLine', 'muted'),
            { type: 'actions', items: { $: 'data.modeActions' } },
            text('mainTitle', 'muted'),
            { type: 'options', id: 'main', options: { $: 'data.mainOptions' }, selected: { $: 'data.mainEffort' } },
            text('subTitle', 'muted'),
            { type: 'options', id: 'sub', options: { $: 'data.subOptions' }, selected: { $: 'data.subEffort' } },
            text('note', 'muted'),
            text('notebookTitle'),
            text('notebook'),
            text('notebookNote', 'muted'),
            text('subagentTitle'),
            { type: 'options', id: 'pickChild', options: { $: 'data.subagentOptions' }, selected: { $: 'data.selectedChild' } },
            { type: 'list', items: { $: 'data.transcript' } },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const sessionId = scope?.sessionId
        const en = localeEn(caps)
        if (!sessionId) {
          try {
            emit({ note: en ? 'Open a chat first' : '请先进入一个对话' })
          } catch {
            /* ignore */
          }
          return () => {}
        }
        let stopped = false
        let running = false
        const controller = new AbortController()
        const push = (value) => {
          if (stopped) return
          try {
            emit(value)
          } catch {
            /* the bridge may have dropped this feed */
          }
        }
        const tick = async () => {
          if (stopped || running) return
          running = true
          try {
            const data = await buildData(ctx, sessionId, { signal: controller.signal, en })
            push(data)
          } catch (error) {
            push({
              statusLine: en ? 'Consultant' : '顾问',
              note: clipChars(`${en ? 'Host unreachable' : '无法连接宿主'}：${msgOf(error)}`, 300),
            })
          } finally {
            running = false
          }
        }
        const timer = setInterval(tick, POLL_MS)
        timer.unref?.()
        tick()
        return () => {
          stopped = true
          clearInterval(timer)
          controller.abort()
        }
      },
      actions: {
        main: (scope, event) => deferred('保存中', async (signal) => {
          if (!scope?.sessionId) return { toast: '请先进入一个对话' }
          const value = optionValue(event)
          if (!value) return { toast: '没有可保存的档位' }
          const res = await requestJson(ctx, '/settings', {
            method: 'POST',
            body: { sessionId: scope.sessionId, mainEffort: value },
            signal,
          })
          const applied = res?.mainEffort?.resolved
          const toast = applied && applied !== value
            ? `已保存（实际 ${EFFORT_LABELS[applied] || applied}）`
            : '主AI档位已保存'
          return {
            type: 'patch',
            id: PANEL,
            data: { mainEffort: value, note: toast },
            toast: clipToast(toast),
          }
        }),
        sub: (scope, event) => deferred('保存中', async (signal) => {
          if (!scope?.sessionId) return { toast: '请先进入一个对话' }
          const value = optionValue(event)
          if (!value) return { toast: '没有可保存的档位' }
          await requestJson(ctx, '/settings', {
            method: 'POST',
            body: { sessionId: scope.sessionId, subEffort: value },
            signal,
          })
          return {
            type: 'patch',
            id: PANEL,
            data: { subEffort: value, note: '子Agent档位已保存' },
            toast: '子Agent档位已保存',
          }
        }),
        toggleMode: (scope, event) => deferred('保存中', async (signal) => {
          if (!scope?.sessionId) return { toast: '请先进入一个对话' }
          const en = localeEn({ locale: event?.locale })
          const state = await requestJson(ctx, `/state?sessionId=${encodeURIComponent(scope.sessionId)}`, { signal })
          const next = !state.consultantMode
          await requestJson(ctx, '/settings', {
            method: 'POST',
            body: { sessionId: scope.sessionId, consultantMode: next },
            signal,
          })
          const authorized = next ? Boolean(state.authorized) : false
          const notebookEnabled = state.notebookEnabled !== false
          const toast = next ? (en ? 'Consultant mode on' : '顾问模式已开启') : (en ? 'Consultant mode off' : '顾问模式已关闭')
          return {
            type: 'patch',
            id: PANEL,
            data: {
              consultantMode: next,
              authorized,
              modeLine: en
                ? `Consultant mode: ${next ? 'on' : 'off'}`
                : `顾问模式：${next ? '开启' : '关闭'}`,
              authLine: en
                ? `Run authorization: ${authorized ? 'confirmed' : 'not confirmed'}`
                : `执行授权：${authorized ? '已确认，主AI可指挥子Agent执行' : '未确认，主AI仅构思'}`,
              modeActions: modeActionsFor(authorized, en, notebookEnabled),
              note: toast,
            },
            toast: clipToast(toast),
          }
        }),
        toggleNotebook: (scope, event) => deferred('保存中', async (signal) => {
          if (!scope?.sessionId) return { toast: '请先进入一个对话' }
          const en = localeEn({ locale: event?.locale })
          const state = await requestJson(ctx, `/state?sessionId=${encodeURIComponent(scope.sessionId)}`, { signal })
          const next = !(state.notebookEnabled !== false)
          await requestJson(ctx, '/settings', {
            method: 'POST',
            body: { sessionId: scope.sessionId, notebookEnabled: next },
            signal,
          })
          const authorized = Boolean(state.authorized)
          const toast = next ? (en ? 'Notebook on' : '记事本已开启') : (en ? 'Notebook off' : '记事本已关闭')
          return {
            type: 'patch',
            id: PANEL,
            data: {
              notebookEnabled: next,
              notebookLine: en
                ? `Notebook: ${next ? 'on' : 'off (auto check / auto classify paused)'}`
                : `记事本：${next ? '开启' : '已关闭（不自动检查、不自动归类）'}`,
              modeActions: modeActionsFor(authorized, en, next),
              note: toast,
            },
            toast: clipToast(toast),
          }
        }),
        authorize: (scope, event) => deferred('确认中', async (signal) => {
          if (!scope?.sessionId) return { toast: '请先进入一个对话' }
          const en = localeEn({ locale: event?.locale })
          const state = await requestJson(ctx, `/state?sessionId=${encodeURIComponent(scope.sessionId)}`, { signal })
          await requestJson(ctx, '/authorize', {
            method: 'POST',
            body: { sessionId: scope.sessionId, authorized: true },
            signal,
          })
          return {
            type: 'patch',
            id: PANEL,
            data: {
              authorized: true,
              authLine: en
                ? 'Run authorization: confirmed'
                : '执行授权：已确认，主AI可指挥子Agent执行',
              modeActions: modeActionsFor(true, en, state.notebookEnabled !== false),
              note: en ? 'Run authorized' : '已确认执行方案',
            },
            toast: en ? 'Run authorized' : '已确认执行',
          }
        }),
        revoke: (scope, event) => deferred('撤回中', async (signal) => {
          if (!scope?.sessionId) return { toast: '请先进入一个对话' }
          const en = localeEn({ locale: event?.locale })
          const state = await requestJson(ctx, `/state?sessionId=${encodeURIComponent(scope.sessionId)}`, { signal })
          await requestJson(ctx, '/authorize', {
            method: 'POST',
            body: { sessionId: scope.sessionId, authorized: false },
            signal,
          })
          return {
            type: 'patch',
            id: PANEL,
            data: {
              authorized: false,
              authLine: en ? 'Run authorization: not confirmed' : '执行授权：未确认，主AI仅构思',
              modeActions: modeActionsFor(false, en, state.notebookEnabled !== false),
              note: en ? 'Authorization revoked' : '已撤回执行授权',
            },
            toast: en ? 'Revoked' : '已撤回授权',
          }
        }),
        pickChild: (scope, event) => deferred('读取对话', async (signal) => {
          if (!scope?.sessionId) return { toast: '请先进入一个对话' }
          const value = optionValue(event)
          if (!value || value === PLACEHOLDER_CHILD) return { toast: '暂无可查看的子Agent' }
          selections.set(scope.sessionId, value)
          const res = await requestJson(
            ctx,
            `/transcript?sessionId=${encodeURIComponent(value)}&limit=${TRANSCRIPT_LIMIT}`,
            { signal },
          )
          const messages = Array.isArray(res?.messages) ? res.messages : []
          return {
            type: 'patch',
            id: PANEL,
            data: { selectedChild: value, transcript: buildTranscript(messages) },
            toast: '已切换子Agent',
          }
        }),
        refresh: (scope, event) => deferred('刷新中', async (signal) => {
          if (!scope?.sessionId) return { toast: '请先进入一个对话' }
          const en = localeEn({ locale: event?.locale })
          const data = await buildData(ctx, scope.sessionId, { signal, en })
          return { type: 'patch', id: PANEL, data, toast: en ? 'Refreshed' : '已刷新' }
        }),
      },
    })
  })
}
