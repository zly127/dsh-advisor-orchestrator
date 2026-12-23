// 记事本（local-notebook）：dsh-go 原生插件。
// 顶栏「记事本」入口打开离线翻页画布（canvas），画布不可用时自动回退到
// 同名 native 面板（上一页 / 下一页 / 页码）。数据来自宿主 dsh-consultant
// 的 GET /dsh-consultant/notebook/pages。
export const name = 'local-notebook'

const PREFIX = '/dsh-consultant'
const DEFAULT_ORIGIN = 'http://127.0.0.1:3080'
const PANEL = 'notebook'
const CANVAS_ID = 'notebook-pages'
const POLL_MS = 5000
const PAGE_CACHE_MS = 1500
const MAX_ENTRIES = 12
const PAGE_BUDGET_BYTES = 12000
const MAX_PAGES = 60
const CANVAS_MAX_ENTRIES = 8
const CANVAS_MAX_ENTRY_CHARS = 400
const CANVAS_MAX_SUMMARY_CHARS = 1500
const CANVAS_BUDGET_BYTES = 30 * 1024

const store = {
  pages: [],
  kindTitle: '',
  updatedAt: '',
  enabled: true,
  sessionId: '',
  version: 0,
  loadedAt: 0,
  error: '',
  loading: null,
}
const pageByScope = new Map()
const activeFeeds = new Set()

function msgOf(error) {
  return error && error.message ? error.message : String(error)
}

function clip(text, max) {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function clipBytes(text, maxBytes) {
  const s = String(text ?? '')
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  let out = ''
  let used = 0
  for (const ch of s) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > maxBytes - 3) break
    out += ch
    used += size
  }
  return `${out}…`
}

function isDisplayablePage(page) {
  if (!page || typeof page !== 'object') return false
  if (String(page.summary || '').trim()) return true
  return Array.isArray(page.entries) && page.entries.some(entry => entry && String(entry.text || '').trim())
}

function visiblePages() {
  return store.pages.slice(0, MAX_PAGES).filter(isDisplayablePage)
}

function normalizeCanvasPage(page) {
  const entries = []
  for (const entry of Array.isArray(page.entries) ? page.entries : []) {
    const text = String(entry && entry.text || '').trim()
    if (!text) continue
    const item = {
      label: String((entry && entry.label) || (entry.role === 'user' ? '用户' : '主AI')),
      text: clip(text, CANVAS_MAX_ENTRY_CHARS),
    }
    const time = String((entry && (entry.time || entry.at)) || '')
    if (time) item.time = time
    entries.push(item)
    if (entries.length >= CANVAS_MAX_ENTRIES) break
  }
  return {
    title: String(page.title || '记事本'),
    sectionId: String(page.sectionId || ''),
    summary: clip(String(page.summary || ''), CANVAS_MAX_SUMMARY_CHARS),
    entries,
    continued: Boolean(page.continued),
  }
}

function emptyCanvasPage() {
  return {
    title: '记事本',
    sectionId: '',
    summary: '记事本还是空的，等主AI记录一些内容吧。',
    entries: [],
    continued: false,
  }
}

function canvasBytes(payload) {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8')
}

// The dsh-go canvas data push has a 32KB budget (we keep 30KB for headroom).
// Shrink long text first, then drop trailing pages (host emits current-kind
// pages first), so pages that still have real content stay readable.
function fitCanvasPayload(payload) {
  if (canvasBytes(payload) <= CANVAS_BUDGET_BYTES) return payload
  const pages = payload.pages
  for (let round = 0; round < 80 && canvasBytes(payload) > CANVAS_BUDGET_BYTES; round++) {
    let changed = false
    for (const page of pages) {
      if (page.summary && page.summary.length > 120) {
        page.summary = page.summary.slice(0, Math.max(120, Math.floor(page.summary.length * 0.7)))
        changed = true
      }
      for (const entry of page.entries || []) {
        if (entry.text && entry.text.length > 80) {
          entry.text = entry.text.slice(0, Math.max(80, Math.floor(entry.text.length * 0.7)))
          changed = true
        }
      }
    }
    if (!changed) break
  }
  while (pages.length > 1 && canvasBytes(payload) > CANVAS_BUDGET_BYTES) pages.pop()
  payload.totalPages = pages.length
  return payload
}

function canvasPayload() {
  let pages = visiblePages().map(normalizeCanvasPage)
  if (pages.length === 0) pages = [emptyCanvasPage()]
  let note = ''
  if (store.error) note = clip(`读取失败：${store.error}`, 100)
  else if (!store.enabled) note = '记事本已关闭（可在顾问面板或网页端开启）。'
  return fitCanvasPayload({
    enabled: store.enabled !== false,
    kindTitle: store.kindTitle || '通用',
    updatedAt: store.updatedAt || '',
    totalPages: pages.length,
    pages,
    note,
  })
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

async function fetchJson(ctx, path, { signal, timeoutMs = 8000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const res = await fetch(hostOrigin(ctx) + PREFIX + path, {
      headers: { accept: 'application/json' },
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
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

async function ensurePages(ctx, { force = false, signal, sessionId = '' } = {}) {
  const key = sessionId || 'global'
  if (!force && store.pages.length > 0 && store.sessionId === key && Date.now() - store.loadedAt < PAGE_CACHE_MS) return store
  if (store.loading) return store.loading
  store.loading = (async () => {
    try {
      const query = key === 'global' ? '' : `?sessionId=${encodeURIComponent(key)}`
      const data = await fetchJson(ctx, `/notebook/pages${query}`, { signal })
      store.pages = Array.isArray(data.pages) ? data.pages : []
      store.kindTitle = String(data.kindTitle || '')
      store.updatedAt = String(data.updatedAt || '')
      store.enabled = data.enabled !== false
      store.sessionId = key
      store.error = ''
      store.loadedAt = Date.now()
      store.version++
    } catch (error) {
      store.error = msgOf(error)
      store.loadedAt = Date.now()
      throw error
    } finally {
      store.loading = null
    }
    return store
  })()
  return store.loading
}

function scopeKey(scope) {
  return scope && scope.sessionId ? scope.sessionId : 'global'
}

function pageIndexFor(scope) {
  const total = visiblePages().length
  if (total === 0) return 0
  const raw = pageByScope.get(scopeKey(scope)) || 0
  return Math.max(0, Math.min(total - 1, raw))
}

function pagePayload(scope) {
  const pages = visiblePages()
  const total = pages.length
  const index = pageIndexFor(scope)
  const page = total > 0 ? pages[index] : null
  const entries = []
  let used = 0
  for (const entry of (page?.entries || []).slice(0, MAX_ENTRIES)) {
    const text = clipBytes(clip(entry.text || '', 400), 360)
    const size = Buffer.byteLength(text, 'utf8') + 60
    if (used + size > PAGE_BUDGET_BYTES) break
    entries.push({
      label: String(entry.label || (entry.role === 'user' ? '用户' : '主AI')),
      text,
      time: String(entry.time || ''),
    })
    used += size
  }
  const summary = clipBytes(clip(page?.summary || '', 900), 1200)
  return {
    pageIndex: index,
    pageNumber: total > 0 ? index + 1 : 0,
    totalPages: total,
    kindTitle: store.kindTitle,
    enabled: store.enabled,
    title: page?.title || '',
    sectionId: page?.sectionId || '',
    continued: Boolean(page?.continued),
    summary,
    entries,
    updatedAt: store.updatedAt,
    note: store.error
      ? `读取失败：${store.error}`
      : (store.enabled === false
        ? '记事本已关闭（可在顾问面板或网页端开启）。'
        : (total > 0 ? '' : '记事本还是空的，等主AI记录一些内容吧')),
  }
}

function panelData(scope) {
  const payload = pagePayload(scope)
  return {
    ...payload,
    statusLine: payload.totalPages > 0
      ? `记事本 · ${payload.kindTitle || '通用'} · 第 ${payload.pageNumber}/${payload.totalPages} 页`
      : `记事本 · ${payload.kindTitle || '通用'}`,
    pageTitle: payload.title ? `${payload.title}${payload.continued ? '（续）' : ''}` : '记事本',
    entryItems: payload.entries.length > 0
      ? payload.entries.map(entry => ({
        title: `${entry.label}${entry.time ? ` · ${shortTime(entry.time)}` : ''}`,
        subtitle: entry.text,
      }))
      : [{ title: '暂无记录', subtitle: payload.note || '这一页还没有逐条记录' }],
    progress: `${payload.pageNumber}/${payload.totalPages}`,
  }
}

function shortTime(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function movePage(scope, delta) {
  const total = visiblePages().length
  if (total === 0) return
  const next = Math.max(0, Math.min(total - 1, pageIndexFor(scope) + delta))
  pageByScope.set(scopeKey(scope), next)
  if (pageByScope.size > 200) {
    const first = pageByScope.keys().next().value
    pageByScope.delete(first)
  }
  store.version++
  pokeFeeds()
}

function pokeFeeds() {
  for (const feed of activeFeeds) {
    try {
      feed.push(feed.kind === 'canvas' ? canvasPayload() : panelData(feed.scope))
    } catch {
      /* feed may be gone */
    }
  }
}

function deferred(label, work) {
  return {
    pending: { label, timeoutMs: 15000 },
    result: async (signal) => {
      try {
        return await work(signal)
      } catch (error) {
        return { toast: clip(`刷新失败：${msgOf(error)}`, 40) }
      }
    },
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    // ---------------- native fallback panel ----------------
    ctx.dshGo.panel(PANEL, {
      view: (scope, caps) => {
        const en = String(caps?.locale || '').toLowerCase().startsWith('en')
        const title = en ? 'Notebook' : '记事本'
        return {
          type: 'stack',
          title,
          children: [
            { type: 'text', text: { $: 'data.statusLine' } },
            { type: 'actions', items: [
              { label: en ? 'Prev' : '‹ 上一页', action: 'prev' },
              { label: en ? 'Next' : '下一页 ›', action: 'next' },
              { label: en ? 'Refresh' : '刷新', action: 'refresh' },
            ] },
            { type: 'text', text: { $: 'data.pageTitle' }, tone: 'muted' },
            { type: 'text', text: { $: 'data.summary' } },
            { type: 'text', text: { $: 'data.note' }, tone: 'muted' },
            { type: 'list', items: { $: 'data.entryItems' } },
            { type: 'text', text: { $: 'data.progress' }, tone: 'muted' },
          ],
        }
      },
      data: (scope, emit, caps) => {
        let stopped = false
        let running = false
        let lastVersion = -1
        const en = String(caps?.locale || '').toLowerCase().startsWith('en')
        const controller = new AbortController()
        const push = (value) => {
          if (stopped) return
          try {
            emit(value)
          } catch {
            /* feed may be gone */
          }
        }
        const feed = { kind: 'panel', scope, push: () => push(panelData(scope)) }
        activeFeeds.add(feed)
        const tick = async () => {
          if (stopped || running) return
          running = true
          try {
            await ensurePages(ctx, { signal: controller.signal, sessionId: scope?.sessionId || '' })
          } catch {
            /* keep the previous pages and surface store.error in note */
          } finally {
            running = false
          }
          if (!stopped) {
            lastVersion = store.version
            feed.push()
          }
        }
        const timer = setInterval(tick, POLL_MS)
        timer.unref?.()
        const watch = setInterval(() => {
          if (stopped || store.version === lastVersion) return
          lastVersion = store.version
          feed.push()
        }, 250)
        watch.unref?.()
        tick()
        return () => {
          stopped = true
          activeFeeds.delete(feed)
          clearInterval(timer)
          clearInterval(watch)
          controller.abort()
        }
      },
      actions: {
        prev: (scope) => {
          movePage(scope, -1)
          return { toast: '上一页' }
        },
        next: (scope) => {
          movePage(scope, 1)
          return { toast: '下一页' }
        },
        refresh: (scope, event) => deferred('刷新中', async (signal) => {
          const en = String(event?.locale || '').toLowerCase().startsWith('en')
          await ensurePages(ctx, { force: true, signal, sessionId: scope?.sessionId || '' })
          pokeFeeds()
          return { toast: en ? 'Refreshed' : '已刷新' }
        }),
      },
    })

    // ---------------- offline page-turning canvas ----------------
    ctx.dshGo.canvas(CANVAS_ID, {
      data: (scope, emit) => {
        let stopped = false
        let running = false
        let lastVersion = -1
        const controller = new AbortController()
        const push = (value) => {
          if (stopped) return
          try {
            emit(value)
          } catch {
            /* feed may be gone */
          }
        }
        const feed = { kind: 'canvas', scope, push: () => push(canvasPayload()) }
        activeFeeds.add(feed)
        const tick = async () => {
          if (stopped || running) return
          running = true
          try {
            await ensurePages(ctx, { signal: controller.signal, sessionId: scope?.sessionId || '' })
          } catch {
            /* keep previous pages */
          } finally {
            running = false
          }
          if (!stopped) {
            lastVersion = store.version
            feed.push()
          }
        }
        const timer = setInterval(tick, POLL_MS)
        timer.unref?.()
        const watch = setInterval(() => {
          if (stopped || store.version === lastVersion) return
          lastVersion = store.version
          feed.push()
        }, 250)
        watch.unref?.()
        tick()
        return () => {
          stopped = true
          activeFeeds.delete(feed)
          clearInterval(timer)
          clearInterval(watch)
          controller.abort()
        }
      },
      actions: {
        prev: (scope) => {
          movePage(scope, -1)
          return { toast: '上一页' }
        },
        next: (scope) => {
          movePage(scope, 1)
          return { toast: '下一页' }
        },
        refresh: (scope, event) => {
          const en = String(event?.locale || '').toLowerCase().startsWith('en')
          // Canvas actions only return a legal toast; the bridge has no canvas
          // patch, so pull fresh pages and push the full data object again.
          void (async () => {
            try {
              await ensurePages(ctx, { force: true, sessionId: scope?.sessionId || '' })
            } catch {
              /* store.error is surfaced in the next payload */
            } finally {
              pokeFeeds()
            }
          })()
          return { toast: en ? 'Refreshing…' : '正在刷新' }
        },
      },
    })
  })
}
