/**
 * dsh-advisor-orchestrator (dsh-advisor) — browser half.
 * Injects a compact effort chip next to the composer model seat and the
 * consultant-mode / notebook controls into the composer tool row.
 * All data goes through the host HTTP routes under /dsh-consultant.
 */
window.__ModuleLoader__.load({
  id: 'dsh-advisor-orchestrator',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PREFIX = '/dsh-consultant'

    async function api(path, options) {
      const res = await fetch(PREFIX + path, options)
      let data = null
      try {
        data = await res.json()
      } catch {
        data = null
      }
      if (!res.ok || (data && data.ok === false)) {
        throw new Error((data && data.message) || `请求失败（${res.status}）`)
      }
      return data
    }

    function labelOf(id) {
      const map = {
        off: '不思考',
        minimal: '极低',
        low: '低',
        medium: '中',
        high: '高',
        xhigh: '很强',
        max: '强思考',
      }
      return map[id] || id || '—'
    }

    function useConsultantState(sessionId) {
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState('')
      const reload = React.useCallback(async () => {
        if (!sessionId) return
        try {
          const next = await api(`/state?sessionId=${encodeURIComponent(sessionId)}`)
          setState(next)
          setError('')
        } catch (err) {
          setError(err && err.message ? err.message : String(err))
        }
      }, [sessionId])
      React.useEffect(() => {
        let alive = true
        const load = async () => {
          if (!alive) return
          await reload()
        }
        load()
        const timer = setInterval(load, 5000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [reload])
      return { state, error, reload, setState }
    }

    const styles = {
      wrap: { position: 'relative', display: 'inline-flex', alignItems: 'center' },
      chip: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        height: 26,
        padding: '0 8px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 11.5,
        lineHeight: 1,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      chipOn: {
        borderColor: 'var(--dsw-alias-state-business-primary, #3964fe)',
        color: 'var(--dsw-alias-state-business-primary, #3964fe)',
      },
      dot: { width: 6, height: 6, borderRadius: 999, background: 'var(--dsw-alias-state-business-primary, #3964fe)' },
      dotOff: { background: 'var(--dsw-alias-border-l4, #666)' },
      pop: {
        position: 'absolute',
        left: 0,
        bottom: 'calc(100% + 8px)',
        zIndex: 80,
        width: 320,
        padding: 12,
        borderRadius: 14,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2, #1c1c1f)',
        boxShadow: '0 18px 48px rgba(0,0,0,.38)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        textAlign: 'left',
      },
      section: { display: 'flex', flexDirection: 'column', gap: 5 },
      title: { fontSize: 12, fontWeight: 650, color: 'var(--dsw-alias-label-primary)' },
      row: { display: 'flex', flexWrap: 'wrap', gap: 4 },
      option: {
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        borderRadius: 999,
        padding: '3px 8px',
        fontSize: 11,
        cursor: 'pointer',
      },
      optionOn: {
        borderColor: 'var(--dsw-alias-state-business-primary, #3964fe)',
        color: 'var(--dsw-alias-state-business-primary, #3964fe)',
        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #3964fe) 10%, transparent)',
      },
      note: { fontSize: 10.5, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
      err: { fontSize: 10.5, lineHeight: 1.5, color: 'var(--dsw-alias-state-error-primary, #f85149)' },
      pre: {
        maxHeight: 320,
        overflow: 'auto',
        margin: 0,
        padding: 10,
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1, #111113)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 11,
        lineHeight: 1.55,
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        userSelect: 'text',
      },
      actions: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
      confirm: {
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        borderRadius: 8,
        padding: '4px 8px',
        fontSize: 11,
        cursor: 'pointer',
      },
      transcript: {
        maxHeight: 300,
        overflow: 'auto',
        padding: 10,
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1, #111113)',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        userSelect: 'text',
      },
      msgLabel: { fontSize: 10.5, fontWeight: 650, marginBottom: 3 },
      msgBody: {
        fontSize: 11.5,
        lineHeight: 1.55,
        color: 'var(--dsw-alias-label-primary)',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
      },
      paper: {
        maxHeight: 360,
        overflow: 'auto',
        padding: '16px 18px',
        borderRadius: 12,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'linear-gradient(180deg, var(--dsw-alias-bg-layer-2, #1c1c1f), var(--dsw-alias-bg-layer-1, #111113))',
        boxShadow: 'inset 0 1px 0 rgba(255,255,255,.06)',
        userSelect: 'text',
      },
      pageBadge: {
        display: 'inline-flex',
        alignItems: 'center',
        padding: '2px 8px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l2)',
        fontSize: 10.5,
        color: 'var(--dsw-alias-label-tertiary)',
      },
      pageTitle: {
        fontSize: 16,
        fontWeight: 700,
        color: 'var(--dsw-alias-label-primary)',
        letterSpacing: '.02em',
      },
      pageText: {
        fontSize: 12,
        lineHeight: 1.7,
        color: 'var(--dsw-alias-label-primary)',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
      },
      entryRow: {
        padding: '7px 0',
        borderTop: '1px dashed var(--dsw-alias-border-l2)',
      },
      entryLabel: {
        fontSize: 10.5,
        fontWeight: 650,
        marginBottom: 2,
        color: 'var(--dsw-alias-label-secondary)',
      },
      pager: { display: 'flex', alignItems: 'center', gap: 8 },
      pageNum: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', minWidth: 64, textAlign: 'center' },
    }

    function shortTime(value) {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    }

    function SubagentBrowser({ sessionId }) {
      const [list, setList] = React.useState(null)
      const [selected, setSelected] = React.useState('')
      const [messages, setMessages] = React.useState([])
      const [loading, setLoading] = React.useState(false)
      const [err, setErr] = React.useState('')
      const aliveRef = React.useRef(true)

      React.useEffect(() => () => { aliveRef.current = false }, [])

      const loadTranscript = React.useCallback(async (childId) => {
        if (!childId) return
        setLoading(true)
        try {
          const data = await api(`/transcript?sessionId=${encodeURIComponent(childId)}&limit=80`)
          if (!aliveRef.current) return
          setMessages(Array.isArray(data.messages) ? data.messages : [])
          setErr('')
        } catch (error) {
          if (!aliveRef.current) return
          setErr(error && error.message ? error.message : String(error))
          setMessages([])
        } finally {
          if (aliveRef.current) setLoading(false)
        }
      }, [])

      const loadList = React.useCallback(async (keepSelection) => {
        try {
          const data = await api(`/subagents?sessionId=${encodeURIComponent(sessionId)}`)
          if (!aliveRef.current) return
          const items = Array.isArray(data.subagents) ? data.subagents : []
          setList(items)
          setErr('')
          const preferred = keepSelection ? selected : ''
          const target = preferred && items.some(item => item.id === preferred) ? preferred : (items[0] ? items[0].id : '')
          if (target) {
            setSelected(target)
            await loadTranscript(target)
          } else {
            setSelected('')
            setMessages([])
          }
        } catch (error) {
          if (!aliveRef.current) return
          setList([])
          setErr(error && error.message ? error.message : String(error))
        }
      }, [sessionId, selected, loadTranscript])

      React.useEffect(() => {
        aliveRef.current = true
        loadList(false)
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [sessionId])

      const pick = (childId) => {
        setSelected(childId)
        loadTranscript(childId)
      }

      return h('div', { style: styles.section },
        h('div', { style: styles.actions },
          h('div', { style: { ...styles.title, flex: 1 } }, '子Agent 对话（主AI ⇄ 子Agent）'),
          h('button', {
            type: 'button',
            style: styles.confirm,
            disabled: loading,
            onClick: () => loadList(true),
          }, loading ? '加载中…' : '刷新'),
        ),
        err ? h('div', { style: styles.err }, err) : null,
        list === null
          ? h('div', { style: styles.note }, '加载中…')
          : list.length === 0
            ? h('div', { style: styles.note }, '暂无子Agent')
            : h('div', { style: styles.row }, list.map(item => h('button', {
              key: item.id,
              type: 'button',
              style: { ...styles.option, ...(selected === item.id ? styles.optionOn : null) },
              title: item.summary || item.id,
              onClick: () => pick(item.id),
            }, `${item.name || item.id}${item.state === 'running' ? ' · 运行中' : ' · 已结束'}`))),
        h('div', { style: styles.transcript },
          messages.length === 0
            ? h('div', { style: styles.note }, selected
              ? (loading ? '加载中…' : '暂无对话记录')
              : '选择一个子Agent查看它与主AI的对话')
            : messages.map((message, index) => h('div', {
              key: `${message.seq}-${message.role}-${index}`,
              style: { marginBottom: 8 },
            },
              h('div', {
                style: {
                  ...styles.msgLabel,
                  color: message.role === 'main'
                    ? 'var(--dsw-alias-state-business-primary, #3964fe)'
                    : 'var(--dsw-alias-label-secondary)',
                },
              }, `${message.label || (message.role === 'main' ? '主AI' : '子Agent')}${message.time ? ` · ${shortTime(message.time)}` : ''}`),
              h('div', { style: styles.msgBody }, message.text || ''),
            )),
        ),
        h('div', { style: styles.note }, '“主AI”是主AI下发给子Agent的指令，“子Agent”是干活AI的回复；推理过程不显示。'),
      )
    }

    function EffortChip({ sessionId }) {
      const { state, error, reload } = useConsultantState(sessionId)
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [message, setMessage] = React.useState('')

      if (!state || state.isChild) return null

      const setEffort = async (key, value) => {
        setBusy(true)
        setMessage('')
        try {
          const result = await api('/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, [key]: value }),
          })
          const applied = key === 'mainEffort' ? result.mainEffort : result.subEffort
          const resolved = applied && applied.resolved ? `（实际 ${labelOf(applied.resolved)}）` : ''
          setMessage(`已保存 ${resolved}`)
          await reload()
        } catch (err) {
          setMessage(err && err.message ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }

      const options = state.effortOptions && state.effortOptions.length
        ? state.effortOptions
        : ['off', 'low', 'high', 'max'].map(id => ({ id, label: labelOf(id) }))

      return h('div', { style: styles.wrap },
        h('button', {
          type: 'button',
          style: { ...styles.chip, ...(open ? styles.chipOn : null) },
          title: '主AI与子Agent 思考强度（独立保存）',
          onClick: () => { setOpen(!open); setMessage('') },
        }, `思考 主·${labelOf(state.mainEffort)} / 子·${labelOf(state.subEffort)}`),
        open ? h('div', { style: { ...styles.pop, width: 360 } },
          h('div', { style: styles.title }, '思考强度（主AI / 子Agent 独立）'),
          h('div', { style: styles.section },
            h('div', { style: styles.note }, `主AI 当前：${labelOf(state.mainEffort)}${state.effectiveMainEffort ? `（生效 ${labelOf(state.effectiveMainEffort)}）` : ''}`),
            h('div', { style: styles.row }, options.map(option => h('button', {
              key: option.id,
              type: 'button',
              style: { ...styles.option, ...(state.mainEffort === option.id ? styles.optionOn : null) },
              disabled: busy,
              onClick: () => setEffort('mainEffort', option.id),
            }, option.label || labelOf(option.id)))),
          ),
          h('div', { style: styles.section },
            h('div', { style: styles.note }, `子Agent 当前：${labelOf(state.subEffort)}（新建/恢复时显式传给子Agent）`),
            h('div', { style: styles.row }, options.map(option => h('button', {
              key: option.id,
              type: 'button',
              style: { ...styles.option, ...(state.subEffort === option.id ? styles.optionOn : null) },
              disabled: busy,
              onClick: () => setEffort('subEffort', option.id),
            }, option.label || labelOf(option.id)))),
          ),
          message ? h('div', { style: styles.note }, message) : null,
          error ? h('div', { style: styles.err }, error) : null,
          h('div', { style: styles.note }, '不满 3 字或模型不支持的档位会按映射回退；原模型/常规参数仍在原控件调整。'),
        ) : null,
      )
    }

    function ConsultantControls({ sessionId }) {
      const { state, reload } = useConsultantState(sessionId)
      const [panel, setPanel] = React.useState(false)
      const [pages, setPages] = React.useState([])
      const [pageIndex, setPageIndex] = React.useState(0)
      const [kindTitle, setKindTitle] = React.useState('')
      const [updatedAt, setUpdatedAt] = React.useState('')
      const [err, setErr] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [subOpen, setSubOpen] = React.useState(false)

      if (!state || state.isChild) return null

      const toggleMode = async () => {
        setBusy(true)
        try {
          await api('/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, consultantMode: !state.consultantMode }),
          })
          if (state.consultantMode) setPanel(false)
          await reload()
        } catch (error) {
          setErr(error && error.message ? error.message : String(error))
        } finally {
          setBusy(false)
        }
      }

      const authorize = async (value) => {
        setBusy(true)
        try {
          await api('/authorize', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, authorized: value }),
          })
          await reload()
        } catch (error) {
          setErr(error && error.message ? error.message : String(error))
        } finally {
          setBusy(false)
        }
      }

      const toggleNotebook = async () => {
        setBusy(true)
        try {
          await api('/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, notebookEnabled: !(state.notebookEnabled !== false) }),
          })
          await reload()
          if (panel) await loadNotebook()
        } catch (error) {
          setErr(error && error.message ? error.message : String(error))
        } finally {
          setBusy(false)
        }
      }

      const loadNotebook = async () => {
        try {
          const data = await api(`/notebook/pages?sessionId=${encodeURIComponent(sessionId)}`)
          const nextPages = Array.isArray(data.pages) ? data.pages : []
          setPages(nextPages)
          setKindTitle(data.kindTitle || '')
          setPageIndex(index => Math.max(0, Math.min(index, Math.max(0, nextPages.length - 1))))
          setUpdatedAt(data.updatedAt || '')
          setErr('')
        } catch (error) {
          setErr(error && error.message ? error.message : String(error))
        }
      }

      const currentPage = pages.length > 0 ? pages[Math.min(pageIndex, pages.length - 1)] : null

      return h('div', { style: styles.wrap },
        h('button', {
          type: 'button',
          style: { ...styles.chip, ...(state.consultantMode ? styles.chipOn : null) },
          disabled: busy,
          onClick: toggleMode,
          title: '顾问思考模式：开启后显示记事本与确认执行方案',
        }, h('span', { style: { ...styles.dot, ...(state.consultantMode ? null : styles.dotOff) } }), '顾问思考模式'),
        state.consultantMode ? h('button', {
          type: 'button',
          style: styles.chip,
          ...(panel ? styles.chipOn : null),
          onClick: () => { setPanel(!panel); if (!panel) loadNotebook(); setSubOpen(false) },
        }, '记事本') : null,
        state.consultantMode ? h('button', {
          type: 'button',
          style: { ...styles.chip, ...(state.notebookEnabled !== false ? styles.chipOn : null) },
          disabled: busy,
          onClick: toggleNotebook,
          title: '会话级开关：关闭后不自动检查、不自动归类，记事本只保留已有内容',
        }, `记事本：${state.notebookEnabled !== false ? '开' : '关'}`) : null,
        state.consultantMode ? h('button', {
          type: 'button',
          style: { ...styles.chip, ...(subOpen ? styles.chipOn : null) },
          onClick: () => { setSubOpen(!subOpen); setPanel(false) },
          title: '查看主AI与子Agent的对话记录',
        }, '子Agent') : null,
        state.consultantMode ? h('button', {
          type: 'button',
          style: { ...styles.chip, ...(state.authorized ? styles.chipOn : null) },
          disabled: busy,
          onClick: () => authorize(!state.authorized),
          title: state.authorized ? '已授权执行；点击撤回' : '点击确认执行方案（等同用户明确说“开始执行”）',
        }, state.authorized ? '已授权执行' : '确认执行方案') : null,
        panel && state.consultantMode ? h('div', { style: { ...styles.pop, width: 420 } },
          h('div', { style: styles.actions },
            h('div', { style: { ...styles.title, flex: 1 } }, `记事本${kindTitle ? ` · ${kindTitle}` : ''}`),
            h('button', { type: 'button', style: styles.confirm, onClick: loadNotebook }, '刷新'),
            h('button', { type: 'button', style: styles.confirm, onClick: () => setPanel(false) }, '关闭'),
          ),
          h('div', { style: styles.actions },
            h('button', {
              type: 'button',
              style: styles.confirm,
              disabled: pageIndex <= 0,
              onClick: () => setPageIndex(index => Math.max(0, index - 1)),
            }, '‹ 上一页'),
            h('div', { style: styles.pageNum }, pages.length ? `第 ${Math.min(pageIndex, pages.length - 1) + 1} / ${pages.length} 页` : '0 / 0'),
            h('button', {
              type: 'button',
              style: styles.confirm,
              disabled: pageIndex >= pages.length - 1,
              onClick: () => setPageIndex(index => Math.min(Math.max(0, pages.length - 1), index + 1)),
            }, '下一页 ›'),
            h('div', { style: { ...styles.note, flex: 1, textAlign: 'right' } }, updatedAt ? `更新 ${shortTime(updatedAt)}` : ''),
          ),
          h('div', { style: styles.paper },
            currentPage
              ? h('div', null,
                h('div', { style: styles.pageTitle }, currentPage.title || '未命名'),
                h('div', { style: { ...styles.note, margin: '4px 0 8px' } },
                  h('span', { style: styles.pageBadge }, `${currentPage.continued ? '续页' : '分类页'} · ${currentPage.sectionId || ''}`)),
                currentPage.summary
                  ? h('div', { style: styles.pageText }, currentPage.summary)
                  : h('div', { style: styles.note }, '（本页暂无摘要正文）'),
                (currentPage.entries || []).length > 0
                  ? h('div', { style: { marginTop: 10 } },
                    currentPage.entries.map((entry, index) => h('div', { key: index, style: styles.entryRow },
                      h('div', { style: styles.entryLabel }, `${entry.label || '记录'}${entry.time ? ` · ${shortTime(entry.time)}` : ''}`),
                      h('div', { style: styles.pageText }, entry.text || ''),
                    )))
                  : h('div', { style: { ...styles.note, marginTop: 10 } }, '（本页暂无逐条记录）'),
              )
              : h('div', { style: styles.note }, '（记事本为空）'),
          ),
          h('div', { style: styles.note }, '每页一条分类：摘要 + 自动归类的逐条记录；完整原文仍保存在 notebook.md 并在每轮开始注入。'),
          err ? h('div', { style: styles.err }, err) : null,
        ) : null,
        subOpen && state.consultantMode ? h('div', { style: { ...styles.pop, width: 420, maxHeight: '70vh', overflow: 'auto' } },
          h(SubagentBrowser, { sessionId }),
        ) : null,
        err && !panel && !subOpen ? h('div', { style: { ...styles.err, marginLeft: 6 } }, err) : null,
      )
    }

    return {
      name: 'dsh-advisor-orchestrator',
      inject: ['slots'],
      apply(ctx) {
        const renderEffort = (props) => h(EffortChip, { sessionId: props.sessionId, key: props.sessionId })
        const renderControls = (props) => h(ConsultantControls, { sessionId: props.sessionId, key: props.sessionId })
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'consultant-effort',
          order: 10,
        }, renderEffort))
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'consultant-controls',
          order: 60,
        }, renderControls))
      },
    }
  },
})
