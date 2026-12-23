/* local-notebook canvas: 翻页记事本。
 *
 * 依赖（vendor 内离线构建，index.html 按相对路径加载）：
 *   - page-flip 2.0.7  -> window.St.PageFlip（翻页动画、触控/滚动、自适应）
 *   - marked 18.4.4    -> window.marked（summary 的 Markdown 渲染）
 *   - DOMPurify 3.5.2  -> window.DOMPurify（净化 Markdown 结果）
 *
 * 数据由宿主 local-notebook 的 canvas 通道推送，形态：
 *   { enabled, kindTitle, updatedAt, totalPages,
 *     pages: [{ title, sectionId, summary, entries: [{ label, text, time? }], continued }],
 *     note }
 * 兼容旧版单页形态（无 pages 数组时拼成一页）。
 * 翻页只做本地动画，不再 invoke 宿主的 prev/next；刷新按钮 invoke('refresh')
 * 触发宿主重新拉取，新数据通过 onInit / onPatch 推送后安全更新页面。
 */
(function () {
  'use strict'

  /* ---------- 常量 ---------- */
  var PAGE_WIDTH = 360
  var PAGE_HEIGHT = 500
  var PAGE_MIN_WIDTH = 250
  var PAGE_MAX_WIDTH = 420
  var PAGE_MIN_HEIGHT = 300
  var PAGE_MAX_HEIGHT = 760
  var MAX_CANVAS_HEIGHT = 820
  var MIN_CANVAS_HEIGHT = 180

  // Markdown 净化：只保留基本排版标签，禁止脚本/样式/外部资源/表单。
  var PURIFY_CONFIG = {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [
      'style', 'script', 'iframe', 'frame', 'frameset', 'form', 'input', 'button',
      'textarea', 'select', 'option', 'object', 'embed', 'link', 'meta', 'base',
      'noscript', 'template', 'img', 'picture', 'video', 'audio', 'source', 'track',
      'canvas', 'svg', 'math'
    ],
    FORBID_ATTR: ['style', 'srcdoc', 'src', 'srcset', 'formaction', 'action', 'poster', 'background'],
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false
  }

  /* ---------- DOM ---------- */
  var stageEl = document.getElementById('stage')
  var bookWrapEl = document.getElementById('book-wrap')
  var statusEl = document.getElementById('status')
  var statusIconEl = document.getElementById('status-icon')
  var statusTitleEl = document.getElementById('status-title')
  var statusDetailEl = document.getElementById('status-detail')
  var bannerEl = document.getElementById('banner')
  var counterEl = document.getElementById('counter')
  var hintEl = document.getElementById('hint')
  var prevBtn = document.getElementById('prev')
  var nextBtn = document.getElementById('next')
  var refreshBtn = document.getElementById('refresh')

  /* ---------- 状态 ---------- */
  var state = {
    data: null,
    signature: '',
    statusKind: 'loading',
    pageCount: 0,
    currentIndex: 0,
    flip: null,
    bookEl: null,
    pendingPages: null,
    updateTimer: 0,
    refreshing: false,
    refreshTimer: 0,
    resizeScheduled: false,
    resizeTimer: 0,
    heightSent: false,
    lastHeight: 0,
    disposed: false
  }

  /* ---------- 工具 ---------- */
  function clamp(value, min, max) {
    if (max < min) return min
    return Math.min(max, Math.max(min, value))
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n)
  }

  function shortTime(value) {
    if (!value) return ''
    var date = new Date(value)
    if (isNaN(date.getTime())) return ''
    return pad2(date.getHours()) + ':' + pad2(date.getMinutes())
  }

  function formatUpdated(value) {
    if (!value) return ''
    var date = new Date(value)
    if (isNaN(date.getTime())) return ''
    var now = new Date()
    var day = pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
    if (date.getFullYear() !== now.getFullYear()) day = date.getFullYear() + '-' + day
    return day + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes())
  }

  function createEl(tag, className, text) {
    var el = document.createElement(tag)
    if (className) el.className = className
    if (text !== undefined && text !== null) el.textContent = String(text)
    return el
  }

  function setHint(text) {
    if (hintEl) hintEl.textContent = text || ''
  }

  /* ---------- 数据归一化 ---------- */
  function normalizePage(page) {
    var entries = []
    var rawEntries = Array.isArray(page.entries) ? page.entries : []
    for (var i = 0; i < rawEntries.length && entries.length < 40; i++) {
      var entry = rawEntries[i]
      if (!entry) continue
      var text = ''
      if (typeof entry === 'string') text = entry
      else if (typeof entry === 'object') text = String(entry.text || '')
      if (!text.trim()) continue
      var label = '记录'
      var time = ''
      if (typeof entry === 'object') {
        label = String(entry.label || (entry.role === 'user' ? '用户' : '主AI'))
        time = String(entry.time || entry.at || '')
      }
      entries.push({ label: label, text: text, time: time })
    }
    return {
      title: String(page.title || ''),
      sectionId: String(page.sectionId || ''),
      summary: String(page.summary || ''),
      entries: entries,
      continued: Boolean(page.continued)
    }
  }

  function normalizeData(raw) {
    var data = raw
    // 宿主可能传 { data: {...} } 或直接传数据对象
    if (data && typeof data === 'object' && data.data && typeof data.data === 'object' &&
        !('pages' in data) && !('summary' in data) && !('title' in data) && !('enabled' in data)) {
      data = data.data
    }
    if (!data || typeof data !== 'object') data = {}

    var rawPages = Array.isArray(data.pages) ? data.pages : null
    if (!rawPages) {
      // 兼容旧版单页数据（待引擎重启生效前宿主可能仍推这种形态）
      if ('summary' in data || 'pageNumber' in data || 'pageIndex' in data || 'totalPages' in data) {
        rawPages = [{
          title: data.title || '',
          sectionId: data.sectionId || '',
          summary: data.summary || '',
          entries: data.entries || [],
          continued: Boolean(data.continued)
        }]
      } else {
        rawPages = []
      }
    }

    var pages = []
    for (var i = 0; i < rawPages.length; i++) {
      var page = rawPages[i]
      if (!page || typeof page !== 'object') continue
      pages.push(normalizePage(page))
    }

    return {
      enabled: data.enabled !== false,
      kindTitle: String(data.kindTitle || '记事本'),
      updatedAt: String(data.updatedAt || ''),
      pages: pages,
      note: String(data.note || '')
    }
  }

  function isPlaceholderText(text) {
    return /还是空的|还没有(任何)?(内容|记录)|暂无(内容|记录)|加载中/.test(text)
  }

  function isEmptyPlaceholder(data) {
    if (data.pages.length === 0) return true
    if (data.pages.length > 1) return false
    var page = data.pages[0]
    if (page.entries.length > 0) return false
    var summary = page.summary.trim()
    if (summary && !isPlaceholderText(summary)) return false
    var title = page.title.trim()
    return !title || title === '记事本'
  }

  function hasDisplayablePages(data) {
    if (isEmptyPlaceholder(data)) return false
    for (var i = 0; i < data.pages.length; i++) {
      var page = data.pages[i]
      if (page.summary.trim() || page.entries.length || page.title.trim()) return true
    }
    return false
  }

  function signatureOf(data) {
    try {
      return JSON.stringify([data.enabled, data.kindTitle, data.updatedAt, data.note, data.pages])
    } catch (_) {
      return String(Date.now())
    }
  }

  /* ---------- 状态判定 ---------- */
  function pickStatus(data) {
    if (!data) {
      return { kind: 'loading', icon: '…', title: '加载中…', detail: '正在读取记事本' }
    }
    if (data.enabled === false) {
      return {
        kind: 'closed',
        icon: '⏸',
        title: '记事本已关闭',
        detail: data.note || '可在顾问面板或网页端重新开启。'
      }
    }
    var hasContent = hasDisplayablePages(data)
    if (/^\s*读取失败/.test(data.note)) {
      if (hasContent) {
        return { kind: 'content', note: data.note, noteKind: 'error' }
      }
      return {
        kind: 'error',
        icon: '!',
        title: '读取失败',
        detail: data.note.replace(/^\s*读取失败[:：]?\s*/, '') || '读取记事本数据时出错，请稍后重试。'
      }
    }
    if (!hasContent) {
      var placeholder = ''
      if (data.pages.length === 1) {
        var summaryText = data.pages[0].summary.trim()
        if (summaryText && isPlaceholderText(summaryText)) placeholder = summaryText
      }
      return {
        kind: 'empty',
        icon: '—',
        title: '还没有记录',
        detail: data.note || placeholder || '等主 AI 记下一些内容，翻页记事本会自动出现。'
      }
    }
    return { kind: 'content', note: data.note }
  }

  function showStatus(info) {
    destroyFlip()
    state.statusKind = info.kind
    state.pageCount = 0
    state.currentIndex = 0
    if (bookWrapEl) bookWrapEl.hidden = true
    if (bannerEl) bannerEl.hidden = true
    if (statusEl) {
      statusEl.hidden = false
      statusEl.setAttribute('data-kind', info.kind)
    }
    if (statusIconEl) statusIconEl.textContent = info.icon || '·'
    if (statusTitleEl) statusTitleEl.textContent = info.title || '记事本'
    if (statusDetailEl) statusDetailEl.textContent = info.detail || ''
    syncControls()
    scheduleResize()
  }

  /* ---------- Markdown ---------- */
  function markdownToSafeHtml(text) {
    var marked = window.marked
    var purifier = window.DOMPurify
    if (!marked || typeof marked.parse !== 'function') return null
    if (!purifier || typeof purifier.sanitize !== 'function') return null
    try {
      var html = marked.parse(String(text))
      if (typeof html !== 'string') return null
      var safe = purifier.sanitize(html, PURIFY_CONFIG)
      return typeof safe === 'string' ? safe : null
    } catch (_) {
      return null
    }
  }

  /* ---------- 页面 DOM ---------- */
  function buildPageEl(page, index, total, data) {
    var root = createEl('div', 'page' + (index === 0 ? ' is-first' : '') + (index === total - 1 ? ' is-last' : ''))
    root.setAttribute('data-page-index', String(index))

    var inner = createEl('div', 'page-inner')

    var top = createEl('div', 'page-top')
    var badge = createEl('span', 'badge', data.kindTitle || '记事本')
    var pager = createEl('span', 'pager', '第 ' + (index + 1) + ' / ' + total + ' 页')
    top.appendChild(badge)
    top.appendChild(pager)
    inner.appendChild(top)

    inner.appendChild(createEl('h1', 'page-title', page.title || '记事本'))

    var meta = []
    if (page.continued) meta.push('续页')
    if (page.sectionId) meta.push(page.sectionId)
    if (index === 0) {
      var updated = formatUpdated(data.updatedAt)
      if (updated) meta.push('更新于 ' + updated)
    }
    if (meta.length) inner.appendChild(createEl('div', 'page-sub', meta.join(' · ')))

    inner.appendChild(createEl('div', 'rule'))

    var body = createEl('div', 'page-body')

    if (page.summary.trim()) {
      var summary = createEl('div', 'summary markdown')
      var safeHtml = markdownToSafeHtml(page.summary)
      if (safeHtml !== null) summary.innerHTML = safeHtml
      else summary.textContent = page.summary
      body.appendChild(summary)
    }

    if (page.entries.length > 0) {
      var listEl = createEl('div', 'entries')
      for (var i = 0; i < page.entries.length; i++) {
        var entry = page.entries[i]
        var card = createEl('div', 'entry')
        var head = createEl('div', 'entry-head')
        head.appendChild(createEl('span', 'entry-label', entry.label || '记录'))
        var timeText = shortTime(entry.time) || (entry.time ? String(entry.time) : '')
        if (timeText) head.appendChild(createEl('span', 'entry-time', timeText))
        card.appendChild(head)
        card.appendChild(createEl('div', 'entry-text', entry.text))
        listEl.appendChild(card)
      }
      body.appendChild(listEl)
    }

    if (!page.summary.trim() && page.entries.length === 0) {
      body.appendChild(createEl('div', 'page-blank', '这一页还没有内容。'))
    }

    inner.appendChild(body)

    var foot = createEl('div', 'page-foot', data.kindTitle || '记事本')
    inner.appendChild(foot)

    root.appendChild(inner)
    return root
  }

  /* ---------- StPageFlip ---------- */
  function getPageFlipCtor() {
    var st = window.St
    if (st && typeof st.PageFlip === 'function') return st.PageFlip
    return null
  }

  function ensureBookEl() {
    if (bookWrapEl) bookWrapEl.innerHTML = ''
    var el = document.createElement('div')
    el.id = 'book'
    el.className = 'book'
    if (bookWrapEl) bookWrapEl.appendChild(el)
    state.bookEl = el
    return el
  }

  function safeIndex(flip) {
    try {
      var index = flip.getCurrentPageIndex()
      return typeof index === 'number' && isFinite(index) ? index : 0
    } catch (_) {
      return 0
    }
  }

  function safeOrientation(flip) {
    try {
      var orientation = typeof flip.getOrientation === 'function' ? flip.getOrientation() : ''
      return orientation === 'landscape' ? 'landscape' : 'portrait'
    } catch (_) {
      return 'portrait'
    }
  }

  function destroyFlip() {
    clearTimeout(state.updateTimer)
    state.updateTimer = 0
    state.pendingPages = null
    var flip = state.flip
    state.flip = null
    state.bookEl = null
    if (flip) {
      try {
        // PageFlip.destroy() 会移除传入的 #book 元素
        flip.destroy()
      } catch (_) {}
    }
    if (bookWrapEl) bookWrapEl.innerHTML = ''
  }

  function mountFlip(pageEls) {
    var PageFlip = getPageFlipCtor()
    if (!PageFlip) {
      showStatus({
        kind: 'error',
        icon: '!',
        title: '翻页组件未加载',
        detail: 'vendor/page-flip.browser.js 未能加载，请重新安装插件。'
      })
      return
    }

    var el = ensureBookEl()
    var start = clamp(state.currentIndex, 0, Math.max(0, pageEls.length - 1))
    var flip = null
    try {
      flip = new PageFlip(el, {
        width: PAGE_WIDTH,
        height: PAGE_HEIGHT,
        size: 'stretch',
        minWidth: PAGE_MIN_WIDTH,
        maxWidth: PAGE_MAX_WIDTH,
        minHeight: PAGE_MIN_HEIGHT,
        maxHeight: PAGE_MAX_HEIGHT,
        showCover: false,
        usePortrait: true,
        startPage: start,
        drawShadow: true,
        flippingTime: 520,
        useMouseEvents: true,
        swipeDistance: 30,
        mobileScrollSupport: true,
        clickEventForward: true,
        showPageCorners: true
      })
    } catch (error) {
      destroyFlip()
      showStatus({
        kind: 'error',
        icon: '!',
        title: '翻页组件初始化失败',
        detail: '记事本暂时无法显示，请刷新或稍后重试。'
      })
      return
    }

    flip.on('flip', function (event) {
      if (!event || typeof event.data !== 'number') return
      state.currentIndex = event.data
      syncControls()
    })
    flip.on('init', function () {
      state.currentIndex = clamp(safeIndex(flip), 0, Math.max(0, state.pageCount - 1))
      syncControls()
      scheduleResize()
    })
    flip.on('update', function () {
      syncControls()
      scheduleResize()
    })
    flip.on('changeOrientation', function () {
      syncControls()
      scheduleResize()
    })
    flip.on('changeState', function (event) {
      // 翻页结束时落定到 read：若期间有等待更新的数据，此时安全重建
      var current = event && event.data ? String(event.data) : ''
      if (current === 'read' && state.pendingPages) flushPendingUpdate()
      syncControls()
    })

    state.flip = flip
    state.pageCount = pageEls.length
    try {
      flip.loadFromHTML(pageEls)
    } catch (error) {
      destroyFlip()
      showStatus({
        kind: 'error',
        icon: '!',
        title: '记事本渲染失败',
        detail: '页面内容无法显示，请刷新重试。'
      })
      return
    }
    state.currentIndex = clamp(safeIndex(flip), 0, Math.max(0, pageEls.length - 1))
    syncControls()
    scheduleResize()
  }

  function scheduleUpdate(pageEls) {
    state.pendingPages = pageEls
    clearTimeout(state.updateTimer)
    state.updateTimer = 0
    flushPendingUpdate()
  }

  function flushPendingUpdate() {
    var flip = state.flip
    if (!flip || !state.pendingPages) return
    var current = 'read'
    try {
      current = typeof flip.getState === 'function' ? flip.getState() : 'read'
    } catch (_) {}
    if (current !== 'read') {
      state.updateTimer = setTimeout(function () {
        state.updateTimer = 0
        if (state.flip && state.pendingPages) flushPendingUpdate()
      }, 80)
      return
    }
    var wait = function () {
      if (state.flip !== flip || !state.pendingPages) return
      var list = state.pendingPages
      state.pendingPages = null
      applyPageUpdate(flip, list)
    }
    // 一帧之后再更新：确保上一轮翻页的临时克隆节点已被库清理
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(wait)
    else setTimeout(wait, 16)
  }

  function applyPageUpdate(flip, pageEls) {
    var target = clamp(state.currentIndex, 0, Math.max(0, pageEls.length - 1))
    try {
      // 传入全新页面节点：绝不修改可能被 usePortrait 克隆过的旧节点
      flip.updateFromHtml(pageEls)
      state.pageCount = pageEls.length
      if (safeIndex(flip) !== target) flip.turnToPage(target)
      state.currentIndex = clamp(safeIndex(flip), 0, Math.max(0, pageEls.length - 1))
      syncControls()
      scheduleResize()
    } catch (_) {
      // updateFromHtml 在某些 webview 上可能失败：安全重建，保留当前页
      state.currentIndex = target
      destroyFlip()
      state.currentIndex = target
      state.pageCount = pageEls.length
      mountFlip(pageEls)
    }
  }

  /* ---------- 内容渲染 ---------- */
  function renderContent(data, status) {
    state.statusKind = 'content'
    if (statusEl) statusEl.hidden = true
    if (bookWrapEl) bookWrapEl.hidden = false

    if (bannerEl) {
      if (status.note) {
        bannerEl.hidden = false
        bannerEl.textContent = status.note
        bannerEl.setAttribute('data-kind', status.noteKind === 'error' ? 'error' : 'info')
      } else {
        bannerEl.hidden = true
        bannerEl.textContent = ''
      }
    }

    var pageEls = []
    for (var i = 0; i < data.pages.length; i++) {
      pageEls.push(buildPageEl(data.pages[i], i, data.pages.length, data))
    }

    if (!state.flip) {
      state.pageCount = pageEls.length
      state.currentIndex = clamp(state.currentIndex, 0, Math.max(0, pageEls.length - 1))
      mountFlip(pageEls)
    } else {
      state.pageCount = pageEls.length
      syncControls()
      scheduleUpdate(pageEls)
    }
  }

  /* ---------- 控制区 ---------- */
  function syncControls() {
    var flip = state.flip
    var count = state.pageCount
    var index = flip ? clamp(safeIndex(flip), 0, Math.max(0, count - 1)) : 0
    state.currentIndex = index
    if (counterEl) {
      counterEl.textContent = flip && count > 0 ? (index + 1) + ' / ' + count : '0 / 0'
    }
    var canPrev = false
    var canNext = false
    if (flip && count > 0) {
      canPrev = index > 0
      if (safeOrientation(flip) === 'landscape') {
        // showCover: false 时横屏按 [0,1]、[2,3] 成对翻页
        canNext = index + 2 < count
      } else {
        canNext = index < count - 1
      }
    }
    if (prevBtn) prevBtn.disabled = !canPrev
    if (nextBtn) nextBtn.disabled = !canNext
  }

  function turn(direction) {
    var flip = state.flip
    if (!flip) return
    var current = 'read'
    try {
      current = typeof flip.getState === 'function' ? flip.getState() : 'read'
    } catch (_) {}
    if (current !== 'read') return
    setHint('')
    try {
      if (direction < 0) flip.flipPrev()
      else flip.flipNext()
    } catch (_) {
      setHint('翻页失败，请重试')
      syncControls()
    }
  }

  function refresh() {
    var api = window.dshCanvas
    if (!api || typeof api.invoke !== 'function') {
      setHint('当前环境不支持刷新')
      return
    }
    if (state.refreshing) return
    state.refreshing = true
    setHint('正在刷新…')
    clearTimeout(state.refreshTimer)
    state.refreshTimer = setTimeout(function () {
      if (!state.refreshing) return
      state.refreshing = false
      setHint('还没有收到新内容，稍后再试')
    }, 6000)
    var pending
    try {
      pending = api.invoke('refresh', {})
    } catch (error) {
      onRefreshError(error)
      return
    }
    if (pending && typeof pending.then === 'function') {
      pending.then(function () {
        // 宿主动作立刻返回 toast，真正数据由 canvas 推送到达
      }).catch(function (error) {
        if (state.refreshing) onRefreshError(error)
      })
    }
  }

  function onRefreshError(error) {
    state.refreshing = false
    clearTimeout(state.refreshTimer)
    var message = error && error.message ? String(error.message) : ''
    setHint(message === 'rate-limited' ? '操作太快了，稍等一下' : '刷新失败，请稍后重试')
  }

  /* ---------- 高度同步 ---------- */
  function scheduleResize() {
    if (state.resizeScheduled) return
    state.resizeScheduled = true
    var run = function () {
      state.resizeScheduled = false
      pushSize()
    }
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run)
    else setTimeout(run, 16)
    clearTimeout(state.resizeTimer)
    state.resizeTimer = setTimeout(function () {
      state.resizeScheduled = false
      pushSize()
    }, 260)
  }

  function pushSize() {
    if (!stageEl) return
    var api = window.dshCanvas
    if (!api) return
    var rect = stageEl.getBoundingClientRect()
    var height = Math.ceil(rect.height + 4)
    if (!height || height < 60) return
    height = clamp(height, MIN_CANVAS_HEIGHT, MAX_CANVAS_HEIGHT)
    if (!state.heightSent) {
      if (typeof api.ready === 'function') {
        api.ready(height)
        state.heightSent = true
        state.lastHeight = height
      } else if (typeof api.resize === 'function') {
        api.resize(height)
        state.heightSent = true
        state.lastHeight = height
      }
      return
    }
    if (Math.abs(height - state.lastHeight) >= 2 && typeof api.resize === 'function') {
      api.resize(height)
      state.lastHeight = height
    }
  }

  /* ---------- 宿主数据入口 ---------- */
  function receive(raw) {
    if (state.disposed) return
    var data
    try {
      data = normalizeData(raw)
    } catch (_) {
      showStatus({
        kind: 'error',
        icon: '!',
        title: '读取失败',
        detail: '记事本数据格式无法识别，请刷新重试。'
      })
      return
    }
    state.data = data
    if (state.refreshing) {
      state.refreshing = false
      clearTimeout(state.refreshTimer)
      state.refreshTimer = 0
      setHint('已更新')
    }
    var signature = signatureOf(data)
    var same = signature === state.signature
    state.signature = signature

    var status = pickStatus(data)
    if (!same || status.kind !== state.statusKind) {
      if (status.kind === 'content') {
        renderContent(data, status)
      } else {
        showStatus(status)
      }
    }
    syncControls()
    scheduleResize()
  }

  /* ---------- 事件 ---------- */
  if (prevBtn) prevBtn.addEventListener('click', function () { turn(-1) })
  if (nextBtn) nextBtn.addEventListener('click', function () { turn(1) })
  if (refreshBtn) refreshBtn.addEventListener('click', refresh)

  window.addEventListener('resize', scheduleResize)
  window.addEventListener('orientationchange', scheduleResize)

  if (window.marked && typeof window.marked.setOptions === 'function') {
    try {
      window.marked.setOptions({ gfm: true, breaks: true })
    } catch (_) {}
  }

  var api = window.dshCanvas
  if (api) {
    showStatus({ kind: 'loading', icon: '…', title: '加载中…', detail: '正在读取记事本' })
    pushSize()
    if (typeof api.onTheme === 'function') {
      api.onTheme(function () { scheduleResize() })
    }
    if (typeof api.onInit === 'function') api.onInit(receive)
    if (typeof api.onPatch === 'function') api.onPatch(receive)
  } else {
    showStatus({
      kind: 'error',
      icon: '!',
      title: '无法显示记事本',
      detail: '当前环境不支持画布，请更新 dsh-go App 或在原生面板中查看。'
    })
    pushSize()
  }
})()
