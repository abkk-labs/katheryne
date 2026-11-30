/**
 * Katheryne · DeepSeek Harness 版（Client 半）
 *
 * 右侧栏一个 Katheryne tab，输入框上方一条常驻横条；新事项用页面内 Toast 提醒。
 * 所有数据从 Host 的 /api/katheryne 来，界面只做显示和发动作。
 */

window.__ModuleLoader__.load({
  id: '@local/katheryne-dsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ID = '@local/katheryne-dsh'
    const KIND = 'katheryne'
    const POLL_MS = 15_000
    const CONFIG_KEY = 'ledgerPath'

    const store = {
      value: { loading: true },
      listeners: new Set(),
      get() { return this.value },
      set(next) {
        this.value = next
        for (const listener of this.listeners) listener()
      },
      subscribe(listener) {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
      },
    }

    let ctxRef
    let refreshPromise = null
    let currentSessionId = ''
    const NOTIFIED_KEY = 'katheryne.notified.v1'
    const notifiedNew = loadNotified()

    function sessionIdOf(props) {
      return typeof props?.sessionId === 'string'
        ? props.sessionId
        : typeof props?.standard?.sessionId === 'string' ? props.standard.sessionId : ''
    }

    function useSessionId(props) {
      const id = sessionIdOf(props)
      React.useEffect(() => {
        if (id) currentSessionId = id
      }, [id])
    }

    function loadNotified() {
      try {
        const raw = localStorage.getItem(NOTIFIED_KEY)
        const value = raw ? JSON.parse(raw) : []
        return new Set(Array.isArray(value) ? value.filter(id => typeof id === 'string') : [])
      } catch {
        return new Set()
      }
    }

    function rememberNotified(ids) {
      for (const id of ids) notifiedNew.add(id)
      try {
        localStorage.setItem(NOTIFIED_KEY, JSON.stringify([...notifiedNew].slice(-200)))
      } catch {
        // 记不住就退化成每个页面提醒一次。
      }
    }

    function messageOf(error) {
      const text = error instanceof Error ? error.message : String(error)
      return text.length > 200 ? `${text.slice(0, 200)}…` : text
    }

    function useSnapshot() {
      const [snapshot, setSnapshot] = React.useState(store.get())
      React.useEffect(() => {
        const unsubscribe = store.subscribe(() => setSnapshot(store.get()))
        setSnapshot(store.get())
        return unsubscribe
      }, [])
      return snapshot
    }

    async function call(op, payload = {}) {
      const response = await fetch('/api/katheryne', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op, ...payload }),
      })
      const data = await response.json().catch(() => null)
      if (!data || typeof data !== 'object') throw new Error(`Katheryne 服务返回 ${response.status}`)
      return data
    }

    function toast(text, success = true, action) {
      if (!text) return false
      try {
        const menus = ctxRef?.get?.('contextMenus')
        if (menus && typeof menus.notify === 'function') {
          menus.notify(text, success, action)
          return true
        }
      } catch {
        // 提示不是关键路径；面板上的「新」标记仍然在。
      }
      return false
    }

    function maybeNotify(view) {
      if (!view) return
      const ids = Array.isArray(view.newItemUids)
        ? view.newItemUids
        : Array.isArray(view.newItems) ? view.newItems : []
      if (ids.length === 0 || !view.notice) return
      // 每个新条目只在这个页面弹一次；只 ack 掉其中一条时不要为剩下的再弹。
      if (ids.every(id => notifiedNew.has(id))) return
      const shown = toast(view.notice, true, {
        label: '知道了',
        run: () => ackAll(),
        failureLabel: '没能标记，请重试',
      })
      if (shown) rememberNotified(ids)
    }

    async function refresh() {
      if (refreshPromise) return refreshPromise
      refreshPromise = (async () => {
        try {
          const data = await call('state', currentSessionId ? { sessionId: currentSessionId } : {})
          if (data.ok && data.view) {
            store.set({ ...data.view, loading: false, bridgeError: null })
            maybeNotify(data.view)
          } else {
            store.set({ ...store.get(), loading: false, bridgeError: data.error || '读不到 Katheryne' })
          }
        } catch (error) {
          store.set({ ...store.get(), loading: false, bridgeError: messageOf(error) })
        } finally {
          refreshPromise = null
        }
      })()
      return refreshPromise
    }

    async function act(source, id, action) {
      try {
        const data = await call('action', { source, id, action })
        if (data.view) store.set({ ...data.view, loading: false, bridgeError: null })
        if (!data.ok) {
          toast(data.error || '操作失败', false)
          return
        }
        if (data.manual) {
          if (data.message) toast(data.message, true)
          if (data.warning) toast(data.warning, false)
          return
        }
        if (data.message) {
          let text = data.message
          const owner = data.owner || data.view?.owner
          if (action === 'adopt') {
            if (data.sent === true) {
              text += `，已告诉${owner || '维护方'}`
            } else {
              const copied = await copyText(data.replyMessage || '')
              text += `；没发出去（${data.sendError || '未知原因'}）。${copied ? `已复制，去${owner || '维护方'}那里粘贴` : '复制也失败了'}，${owner || '维护方'}下次同步时会看到`
            }
          }
          toast(text, true)
        }
        if (data.warning) toast(data.warning, false)
      } catch (error) {
        toast(`操作失败：${messageOf(error)}`, false)
      }
    }

    async function ack(source, id) {
      try {
        const data = await call('action', { source, id, action: 'ack' })
        if (data.view) store.set({ ...data.view, loading: false, bridgeError: null })
      } catch {
        // 标记看过了失败不打扰用户；下次轮询还会在。
      }
    }

    async function addManual(kind, title) {
      const body = (title || '').trim()
      if (!body) {
        toast('先写一句话', false)
        return false
      }
      try {
        const data = await call('add', { kind, title: body })
        if (data.view) store.set({ ...data.view, loading: false, bridgeError: null })
        if (!data.ok) {
          toast(data.error || '添加失败', false)
          return false
        }
        if (data.message) toast(data.message, true)
        return true
      } catch (error) {
        toast(`添加失败：${messageOf(error)}`, false)
        return false
      }
    }

    async function setProjectExtract(project, action) {
      try {
        const data = await call('extract', { project, action })
        if (data.view) store.set({ ...data.view, loading: false, bridgeError: null })
        if (!data.ok) {
          toast(data.error || '设置失败', false)
          return false
        }
        if (action === 'enable') toast('已开启：会用模型读这个项目的对话，花少量额度')
        else if (action === 'disable') toast('已关闭这个项目的自动抽取')
        else if (action === 'run') toast('开始整理，好了会出现在「自动抽取」组里')
        return true
      } catch (error) {
        toast(`设置失败：${messageOf(error)}`, false)
        return false
      }
    }

    async function draftForward(item) {
      try {
        const data = await call('draft', { source: item.sourceKey, id: item.id })
        if (data.view) store.set({ ...data.view, loading: false, bridgeError: null })
        if (!data.ok) {
          toast(data.error || '起草失败', false)
          return false
        }
        toast(data.message || '已起草，可直接转发', true)
        return true
      } catch (error) {
        toast(`起草失败：${messageOf(error)}`, false)
        return false
      }
    }

    async function ackAll() {
      try {
        const data = await call('action', { action: 'ackAll' })
        if (data.view) store.set({ ...data.view, loading: false, bridgeError: null })
      } catch (error) {
        toast(`没能标记：${messageOf(error)}`, false)
      }
    }

    async function copyText(text) {
      if (typeof text !== 'string' || text === '') return false
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        // 继续试旧办法。
      }
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        document.body.appendChild(area)
        area.select()
        const copied = document.execCommand('copy')
        area.remove()
        return copied
      } catch {
        return false
      }
    }

    async function sendReply(item, text) {
      const body = (text || '').trim()
      if (!body) {
        toast('先写一句回复', false)
        return false
      }
      try {
        const data = await call('reply', { source: item.sourceKey, id: item.id, text: body })
        if (!data.ok) {
          const owner = data.owner || item.sourceOwner || '维护方'
          const copied = await copyText(data.message || body)
          toast(`没写进记账文件。${copied ? `已复制，去${owner}那里粘贴` : '复制也失败了'}`, false)
          return false
        }
        if (data.sent) {
          toast(`已发给${data.owner || '维护方'}`, true)
          return true
        }
        // 事件已经写了，维护方下次同步会看到；直接发失败也不用再复制。
        toast(`已记下，${data.owner || '维护方'}下次同步时会看到`, true)
        return true
      } catch (error) {
        toast(`发送失败：${messageOf(error)}`, false)
        return false
      }
    }

    function openPanel() {
      try {
        ctxRef.sidebarRight.openTab(KIND)
      } catch (error) {
        toast(`打不开面板：${messageOf(error)}`, false)
      }
    }

    function openLink(url) {
      return event => {
        event.preventDefault()
        window.open(url, '_blank', 'noopener,noreferrer')
      }
    }

    function formatTime(ms) {
      if (!ms) return ''
      const date = new Date(ms)
      const pad = value => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function countsText(counts) {
      const parts = []
      if (counts.decide) parts.push(`要你定 ${counts.decide}`)
      if (counts.ask) parts.push(`要问 ${counts.ask}`)
      if (counts.later) parts.push(`到时 ${counts.later}`)
      return parts.join(' · ')
    }

    function errorShort(error) {
      if (!error) return '记账文件读不了'
      if (error.kind === 'missing') return '记账文件不存在'
      return '记账文件读不了'
    }

    // ---------- Markdown（只做显示需要的那几种，全部按文本节点渲染） ----------

    function inlineNodes(text) {
      const parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g)
      const nodes = []
      parts.forEach((part, index) => {
        if (!part) return
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
          nodes.push(h('strong', { key: index }, part.slice(2, -2)))
          return
        }
        if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
          nodes.push(h('code', { key: index, className: 'kk-code-inline' }, part.slice(1, -1)))
          return
        }
        const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
        if (link && /^https?:\/\//i.test(link[2])) {
          nodes.push(h('a', {
            key: index,
            href: link[2],
            target: '_blank',
            rel: 'noopener noreferrer',
            onClick: openLink(link[2]),
          }, link[1]))
          return
        }
        nodes.push(part)
      })
      return nodes
    }

    function renderMarkdown(text) {
      if (typeof text !== 'string' || text.trim() === '') return null
      const lines = text.replace(/\r\n/g, '\n').split('\n')
      const blocks = []
      let paragraph = []
      let list = null
      let code = null

      const flushParagraph = () => {
        if (paragraph.length === 0) return
        const children = []
        paragraph.forEach((line, index) => {
          if (index > 0) children.push(h('br', { key: `br${index}` }))
          children.push(h(React.Fragment, { key: `t${index}` }, inlineNodes(line)))
        })
        blocks.push(h('p', { key: `p${blocks.length}`, className: 'kk-p' }, children))
        paragraph = []
      }
      const flushList = () => {
        if (!list) return
        blocks.push(h(list.ordered ? 'ol' : 'ul', { key: `l${blocks.length}`, className: 'kk-list' },
          list.items.map((item, index) => h('li', { key: index }, inlineNodes(item)))))
        list = null
      }

      for (const line of lines) {
        if (code !== null) {
          if (/^\s*```/.test(line)) {
            blocks.push(h('pre', { key: `c${blocks.length}`, className: 'kk-pre' }, h('code', null, code.join('\n'))))
            code = null
          } else {
            code.push(line)
          }
          continue
        }
        if (/^\s*```/.test(line)) {
          flushParagraph()
          flushList()
          code = []
          continue
        }
        if (line.trim() === '') {
          flushParagraph()
          flushList()
          continue
        }
        const heading = line.match(/^(#{1,3})\s+(.*)$/)
        if (heading) {
          flushParagraph()
          flushList()
          blocks.push(h('h4', { key: `h${blocks.length}`, className: 'kk-h4' }, inlineNodes(heading[2])))
          continue
        }
        const unordered = line.match(/^\s*[-*]\s+(.*)$/)
        if (unordered) {
          flushParagraph()
          if (!list || list.ordered) {
            flushList()
            list = { ordered: false, items: [] }
          }
          list.items.push(unordered[1])
          continue
        }
        const ordered = line.match(/^\s*\d+\.\s+(.*)$/)
        if (ordered) {
          flushParagraph()
          if (!list || !list.ordered) {
            flushList()
            list = { ordered: true, items: [] }
          }
          list.items.push(ordered[1])
          continue
        }
        flushList()
        paragraph.push(line)
      }
      if (code !== null) {
        blocks.push(h('pre', { key: `c${blocks.length}`, className: 'kk-pre' }, h('code', null, code.join('\n'))))
      }
      flushParagraph()
      flushList()
      return blocks
    }

    // ---------- 样式 ----------

    const CSS = `
.kk-band {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 760px);
  margin: 0 auto;
  padding: 2px 12px 4px;
  font-size: 12px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.kk-band-brand { font-weight: 600; color: var(--dsw-alias-label-primary); white-space: nowrap; }
.kk-band-counts { color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.kk-band .kk-dim { color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.kk-band .kk-new-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-state-success-primary); }
.kk-band .kk-btn { flex: none; }
.kk-warn { color: var(--dsw-alias-state-warn-primary); }
.kk-btn {
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-brand-primary);
  padding: 1px 6px;
  font: inherit;
  cursor: pointer;
}
.kk-btn:hover { background: var(--dsw-alias-bg-layer-2); }
.kk-panel {
  box-sizing: border-box;
  height: 100%;
  overflow-y: auto;
  padding: 14px 16px 40px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
}
.kk-panel * { box-sizing: border-box; }
.kk-panel-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.kk-add-btn {
  margin-left: auto;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-brand-primary);
  padding: 1px 8px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.kk-add-btn:hover { background: var(--dsw-alias-bg-layer-2); }
.kk-add { display: flex; align-items: center; gap: 6px; margin: 8px 0 2px; }
.kk-add select, .kk-add input {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  padding: 3px 6px;
}
.kk-add input { flex: 1 1 auto; min-width: 0; }
.kk-add input:focus, .kk-add select:focus { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.kk-group { margin-top: 18px; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 10px; }
.kk-group-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.kk-group-title { font-size: 14px; line-height: 22px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.kk-group-meta { display: flex; gap: 6px; flex-wrap: wrap; font-size: 11px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.kk-group-doc { margin-left: auto; font-size: 11px; }
.kk-group-doc a { color: var(--dsw-alias-brand-primary); text-decoration: none; }
.kk-group-doc a:hover { text-decoration: underline; }
.kk-group-empty { margin: 4px 0 0; }
.kk-panel-title { margin: 0; font-size: 15px; line-height: 24px; font-weight: 600; }
.kk-panel-summary { color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.kk-panel-doc { margin-left: auto; font-size: 12px; }
.kk-panel-doc a, .kk-panel a { color: var(--dsw-alias-brand-primary); text-decoration: none; }
.kk-panel a:hover { text-decoration: underline; }
.kk-banner {
  margin: 10px 0 0;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.kk-banner-warn { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-secondary, var(--dsw-alias-border-l1)); }
.kk-empty { padding: 24px 0; color: var(--dsw-alias-label-secondary); }
.kk-empty-dim { color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.kk-section { margin-top: 18px; }
.kk-h3 { margin: 0 0 2px; font-size: 12px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-tertiary); }
.kk-card { padding: 10px 0 12px; border-top: 1px solid var(--dsw-alias-border-l1); }
.kk-head { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.kk-title-btn {
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  word-break: break-word;
}
.kk-title-btn:hover { text-decoration: underline; }
.kk-new { flex: none; color: var(--dsw-alias-state-success-primary); font-size: 11px; font-weight: 600; }
.kk-arrow { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.kk-wait { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.kk-wait.kk-warn { color: var(--dsw-alias-state-warn-primary); }
.kk-id { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.kk-sync { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.kk-detail { margin-top: 4px; }
.kk-field { display: flex; gap: 6px; margin-top: 3px; font-size: 12px; line-height: 19px; }
.kk-label { flex: none; color: var(--dsw-alias-label-tertiary); }
.kk-accent { color: var(--dsw-alias-state-success-primary); }
.kk-value { min-width: 0; color: var(--dsw-alias-label-secondary); word-break: break-word; }
.kk-md { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 19px; word-break: break-word; }
.kk-p { margin: 4px 0; }
.kk-list { margin: 4px 0; padding-left: 18px; }
.kk-h4 { margin: 8px 0 2px; font-size: 12px; font-weight: 600; }
.kk-pre { margin: 6px 0; padding: 8px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); white-space: pre-wrap; word-break: break-word; font-size: 12px; line-height: 18px; }
.kk-code-inline { padding: 0 3px; border-radius: 4px; background: var(--dsw-alias-bg-layer-2); font-size: 12px; }
.kk-links a { margin-right: 8px; }
.kk-actions { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; margin-top: 4px; }
.kk-action {
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-brand-primary);
  padding: 1px 5px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.kk-action:hover { background: var(--dsw-alias-bg-layer-2); }
.kk-action-success { color: var(--dsw-alias-state-success-primary); }
.kk-action-quiet { color: var(--dsw-alias-label-tertiary); }
.kk-forward { margin-top: 6px; }
.kk-forward-box { margin-top: 4px; padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); white-space: pre-wrap; word-break: break-word; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.kk-reply { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }
.kk-reply textarea {
  width: 100%;
  min-height: 64px;
  resize: vertical;
  padding: 7px 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
}
.kk-reply textarea:focus { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.kk-extract { margin-top: 18px; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 12px; }
.kk-extract-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
.kk-extract-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; }
.kk-extract-hint { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
.kk-extract-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 5px 0; }
.kk-extract-name { font-size: 12px; min-width: 0; word-break: break-all; }
.kk-extract-meta { color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.kk-extract-confirm { color: var(--dsw-alias-label-secondary); font-size: 11px; }
.kk-foot { margin-top: 20px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.kk-dim { color: var(--dsw-alias-label-tertiary); }
`

    function Styles() {
      return h('style', null, CSS)
    }

    // ---------- 输入框上方横条 ----------

    function Band(props) {
      useSessionId(props)
      const snapshot = useSnapshot()
      if (snapshot.loading) return null
      const band = snapshot.band || {}
      const counts = snapshot.counts || { ask: 0, decide: 0, later: 0 }
      const errors = Array.isArray(snapshot.errors) ? snapshot.errors : []
      const hasError = snapshot.hasError === true || errors.length > 0
      if (!band.visible && !hasError) return null
      const children = [
        h('span', { key: 'brand', className: 'kk-band-brand' }, 'Katheryne'),
      ]
      if (band.visible) {
        children.push(h('span', { key: 'counts', className: 'kk-band-counts' }, countsText(counts)))
      }
      if (band.visible && band.oldest > 0) {
        children.push(h('span', {
          key: 'wait',
          className: band.warn ? 'kk-warn' : 'kk-dim',
        }, `最久等 ${band.oldest} 天`))
      }
      if (band.newText) {
        children.push(h('span', {
          key: 'new',
          className: 'kk-new-text',
          title: snapshot.notice || '',
        }, band.newText))
      }
      if (hasError) {
        children.push(h('span', {
          key: 'error',
          className: 'kk-warn',
          title: errors[0]?.message || '',
        }, errorShort(errors[0])))
      }
      children.push(h('span', { key: 'chevron', className: 'kk-dim' }, '›'))
      children.push(h('button', {
        key: 'open',
        type: 'button',
        className: 'kk-btn',
        onClick: openPanel,
      }, '打开'))
      if (band.newText) {
        children.push(h('button', {
          key: 'ack',
          type: 'button',
          className: 'kk-btn',
          onClick: ackAll,
        }, '知道了'))
      }
      return h('div', { className: 'kk-band', role: 'group', 'aria-label': 'Katheryne' }, h(Styles), children)
    }

    // ---------- 右侧栏面板 ----------

    function field(key, label, value, accent = false) {
      if (value === undefined || value === null || value === '') return null
      return h('div', { key, className: 'kk-field' },
        h('span', { className: accent ? 'kk-label kk-accent' : 'kk-label' }, `${label}：`),
        h('span', { className: 'kk-value' }, value))
    }

    function actionButton(key, label, run, tone) {
      return h('button', {
        key,
        type: 'button',
        className: `kk-action${tone ? ` kk-action-${tone}` : ''}`,
        onClick: event => {
          event.preventDefault()
          run()
        },
      }, label)
    }

    function ItemCard(props) {
      const {
        item, collapsed, forwardOpen, replyFor, replyText,
        onToggle, onToggleForward, onAct, onReply, onReplyText, onSubmitReply, onCancelReply,
        onCopyForward, onDraftForward,
      } = props
      const isOpen = !collapsed
      const head = h('div', { className: 'kk-head' },
        item.isNew ? h('span', { key: 'new', className: 'kk-new' }, '新') : null,
        h('button', {
          key: 'title',
          type: 'button',
          className: 'kk-title-btn',
          'aria-expanded': isOpen,
          onClick: () => onToggle(item),
        }, item.title),
        h('span', { key: 'arrow', className: 'kk-arrow' }, isOpen ? '▾' : '▸'),
        item.kind === 'ask' && item.waitingDays > 0
          ? h('span', {
            key: 'wait',
            className: item.waitingWarn ? 'kk-wait kk-warn' : 'kk-wait',
          }, `已等 ${item.waitingDays} 天`)
          : null,
        item.syncPending ? h('span', { key: 'sync', className: 'kk-sync' }, '等记账对话同步') : null,
        h('span', { key: 'id', className: 'kk-id' }, item.id))

      const detail = []
      if (item.who) detail.push(field('who', '找谁', item.who))
      if (item.background) {
        detail.push(h('div', { key: 'background', className: 'kk-md' }, renderMarkdown(item.background)))
      }
      if (item.expect) detail.push(field('expect', '要对方回', item.expect))
      if (item.options) detail.push(field('options', '可选项', item.options))
      if (item.suggestion) detail.push(field('suggestion', '建议', item.suggestion, true))
      if (item.when) detail.push(field('when', '什么时候', item.when))
      if (item.why) detail.push(field('why', '为什么要你点头', item.why))
      if (item.status === 'done' || item.syncPending) {
        if (item.doneAt) detail.push(field('doneAt', '办完', formatTime(item.doneAt)))
        if (item.closedText) detail.push(field('note', item.syncPending ? '本地标记' : '说明', item.closedText))
      }
      const linksBlock = item.links?.length
        ? h('div', { key: 'links', className: 'kk-field' },
          h('span', { className: 'kk-label' }, '链接：'),
          h('span', { className: 'kk-value kk-links' },
            item.links.map((link, index) => h('a', {
              key: index,
              href: link.url,
              target: '_blank',
              rel: 'noopener noreferrer',
              onClick: openLink(link.url),
            }, link.label))))
        : null

      const forward = item.forward || ''
      const forwardLines = forward.split('\n').filter(line => line.trim() !== '')
      const forwardLong = forwardLines.length > 2 || forward.length > 140
      const shownForward = forwardOpen || !forwardLong
        ? forward
        : forwardLines.slice(0, 2).join('\n').slice(0, 140)
      const forwardBlock = item.kind === 'ask' && forward
        ? h('div', { className: 'kk-forward' },
          h('div', { className: 'kk-label' }, '可直接转发：'),
          h('div', { className: 'kk-forward-box' }, shownForward),
          forwardLong
            ? h('button', {
              type: 'button',
              className: 'kk-action',
              onClick: () => onToggleForward(item.uid),
            }, forwardOpen ? '收起全文' : '展开全文')
            : null)
        : null

      const actions = []
      if (item.manual || item.extract) {
        if (item.status === 'open') {
          if (item.kind === 'ask' && item.forward) {
            actions.push(actionButton('copy', '复制转发', () => onCopyForward(item)))
          }
          if (item.canDraft) {
            actions.push(actionButton('draft', '起草转发', () => onDraftForward(item)))
          }
          if (item.kind === 'decide' && item.suggestion) {
            actions.push(actionButton('adopt', '采纳建议', () => onAct(item, 'adopt'), 'success'))
          }
          actions.push(actionButton('done', '完成', () => onAct(item, 'done'), 'success'))
          actions.push(actionButton('dismiss', '忽略', () => onAct(item, 'dismiss'), 'quiet'))
        } else if (item.status === 'done') {
          actions.push(actionButton('undo', '撤销', () => onAct(item, 'undo')))
        }
      } else if (item.syncPending) {
        actions.push(actionButton('undo', '撤销', () => onAct(item, 'undo')))
      } else if (item.status === 'open') {
        if (item.kind === 'ask' && item.forward) {
          actions.push(actionButton('copy', '复制转发', () => onCopyForward(item)))
        }
        if (item.kind === 'decide' && item.suggestion) {
          actions.push(actionButton('adopt', '采纳建议', () => onAct(item, 'adopt'), 'success'))
        }
        actions.push(actionButton('done', '完成', () => onAct(item, 'done'), 'success'))
        actions.push(actionButton('dismiss', '忽略', () => onAct(item, 'dismiss'), 'quiet'))
        if (item.kind === 'ask' && item.canReply !== false) {
          actions.push(actionButton('reply', '回复', () => onReply(item)))
        }
      }

      return h('div', { className: 'kk-card' },
        head,
        detail.length ? h('div', { className: 'kk-detail' }, detail) : null,
        isOpen ? linksBlock : null,
        isOpen ? forwardBlock : null,
        actions.length ? h('div', { className: 'kk-actions' }, actions) : null,
        replyFor
          ? h('div', { className: 'kk-reply' },
            h('textarea', {
              value: replyText,
              rows: 3,
              placeholder: '写一句回复…',
              onChange: event => onReplyText(event.target.value),
            }),
            h('div', { className: 'kk-actions' },
              h('button', {
                type: 'button',
                className: 'kk-action kk-action-success',
                onClick: () => onSubmitReply(item),
              }, '发送'),
              h('button', {
                type: 'button',
                className: 'kk-action kk-action-quiet',
                onClick: onCancelReply,
              }, '取消')))
          : null)
    }

    function Panel(props) {
      useSessionId(props)
      const snapshot = useSnapshot()
      const [collapsed, setCollapsed] = React.useState(() => new Set())
      const [forwardOpen, setForwardOpen] = React.useState(() => new Set())
      const [doneOpen, setDoneOpen] = React.useState(() => new Set())
      const [replyFor, setReplyFor] = React.useState(null)
      const [replyText, setReplyText] = React.useState('')
      const [addOpen, setAddOpen] = React.useState(false)
      const [addKind, setAddKind] = React.useState('ask')
      const [addTitle, setAddTitle] = React.useState('')
      const [confirmExtract, setConfirmExtract] = React.useState('')

      const toggle = item => {
        setCollapsed(previous => {
          const next = new Set(previous)
          if (next.has(item.uid)) next.delete(item.uid)
          else next.add(item.uid)
          return next
        })
        if (item.isNew) void ack(item.sourceKey, item.id)
      }

      const toggleForward = uid => {
        setForwardOpen(previous => {
          const next = new Set(previous)
          if (next.has(uid)) next.delete(uid)
          else next.add(uid)
          return next
        })
      }

      const startReply = item => {
        if (replyFor === item.uid) {
          setReplyFor(null)
          setReplyText('')
          return
        }
        setReplyFor(item.uid)
        setReplyText('')
      }

      const submitReply = async item => {
        const done = await sendReply(item, replyText)
        if (done) {
          setReplyFor(null)
          setReplyText('')
        }
      }

      const copyForward = async item => {
        const copied = await copyText(item.forward)
        toast(copied ? `已复制 ${item.id} 的转发文字` : '复制失败', copied)
      }

      const draftForwardFor = async item => {
        await draftForward(item)
      }

      const submitAdd = async () => {
        if (!addTitle.trim()) {
          toast('先写一句话', false)
          return
        }
        const ok = await addManual(addKind, addTitle)
        if (ok) {
          setAddOpen(false)
          setAddTitle('')
        }
      }

      const renderItem = item => h(ItemCard, {
        key: item.uid,
        item,
        collapsed: collapsed.has(item.uid),
        forwardOpen: forwardOpen.has(item.uid),
        replyFor: replyFor === item.uid,
        replyText,
        onToggle: toggle,
        onToggleForward: toggleForward,
        onAct: (target, action) => { void act(target.sourceKey, target.id, action) },
        onReply: startReply,
        onReplyText: setReplyText,
        onSubmitReply: submitReply,
        onCancelReply: () => { setReplyFor(null); setReplyText('') },
        onCopyForward: copyForward,
        onDraftForward: draftForwardFor,
      })

      const groupMeta = group => {
        if (group.manual) {
          const parts = []
          if (group.error) {
            parts.push(h('span', { key: 'error', className: 'kk-warn' }, group.error.message || '~/.katheryne/me.json 读不了'))
          } else {
            parts.push(h('span', { key: 'manual' }, '你手动加的，存在 ~/.katheryne/me.json'))
          }
          if (group.stateWarning) {
            parts.push(h('span', { key: 'state', className: 'kk-warn' }, group.stateWarning))
          }
          return h('span', { className: 'kk-group-meta' }, parts)
        }
        const parts = []
        if (group.error) {
          parts.push(h('span', { key: 'error', className: 'kk-warn' }, group.error.message || '记账文件读不了'))
        } else if (group.writing) {
          parts.push(h('span', { key: 'writing' }, '记账文件刚改过，可能正在写'))
        } else {
          const updated = Date.parse(group.updatedAt || '')
          const time = Number.isNaN(updated) ? '未知' : formatTime(updated)
          parts.push(h('span', {
            key: 'time',
            className: group.stale ? 'kk-warn' : 'kk-dim',
          }, `最后更新 ${time}${group.stale ? '（超过 24 小时没更新）' : ''}`))
        }
        if (group.stateWarning) {
          parts.push(h('span', { key: 'state', className: 'kk-warn' }, group.stateWarning))
        }
        return h('span', { className: 'kk-group-meta' }, parts)
      }

      const groupDoc = group => group.doc
        ? h('span', { className: 'kk-group-doc' },
          h('a', {
            href: group.doc.url,
            target: '_blank',
            rel: 'noopener noreferrer',
            onClick: openLink(group.doc.url),
          }, group.doc.label))
        : null

      const renderGroup = group => {
        const open = group.open || { ask: [], decide: [], later: [] }
        const done = group.done || []
        const expanded = doneOpen.has(group.key)
        const shownDone = expanded ? done : done.slice(0, 5)
        const hasOpen = open.ask.length + open.decide.length + open.later.length > 0
        const empty = !hasOpen && done.length === 0

        return h('section', { key: group.key, className: 'kk-group', 'data-source': group.key },
          h('div', { className: 'kk-group-head' },
            h('span', { className: 'kk-group-title' }, group.name),
            groupMeta(group),
            groupDoc(group)),
          empty && !group.error
            ? h('p', { className: 'kk-group-empty kk-dim' }, '没有待你处理的事')
            : null,
          open.ask.length
            ? h('section', { className: 'kk-section' },
              h('h3', { className: 'kk-h3' }, `一、要问 / 回复  ${open.ask.length}`),
              open.ask.map(renderItem))
            : null,
          open.decide.length
            ? h('section', { className: 'kk-section' },
              h('h3', { className: 'kk-h3' }, `二、要你定  ${open.decide.length}`),
              open.decide.map(renderItem))
            : null,
          open.later.length
            ? h('section', { className: 'kk-section' },
              h('h3', { className: 'kk-h3' }, `三、到时点头  ${open.later.length}`),
              open.later.map(renderItem))
            : null,
          done.length
            ? h('section', { className: 'kk-section' },
              h('h3', { className: 'kk-h3' }, `最近已办完  ${done.length}`),
              shownDone.map(renderItem),
              done.length > 5
                ? h('button', {
                  type: 'button',
                  className: 'kk-action',
                  onClick: () => setDoneOpen(previous => {
                    const next = new Set(previous)
                    if (next.has(group.key)) next.delete(group.key)
                    else next.add(group.key)
                    return next
                  }),
                }, expanded ? '只看最近 5 条' : `展开全部（${done.length}）`)
                : null)
            : null)
      }

      const header = h('div', { className: 'kk-panel-head' },
        h('h2', { className: 'kk-panel-title' }, 'Katheryne'),
        snapshot.counts && countsText(snapshot.counts)
          ? h('span', { className: 'kk-panel-summary' }, countsText(snapshot.counts))
          : null,
        h('button', {
          type: 'button',
          className: 'kk-add-btn',
          onClick: () => setAddOpen(value => !value),
        }, addOpen ? '取消' : '＋ 加一条'))

      const addForm = addOpen
        ? h('div', { className: 'kk-add' },
          h('select', {
            value: addKind,
            'aria-label': '类型',
            onChange: event => setAddKind(event.target.value),
          },
          h('option', { value: 'ask' }, '要问'),
          h('option', { value: 'decide' }, '要你定'),
          h('option', { value: 'later' }, '到时')),
          h('input', {
            value: addTitle,
            placeholder: '加一条，回车添加',
            autoFocus: true,
            onChange: event => setAddTitle(event.target.value),
            onKeyDown: event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void submitAdd()
              }
            },
          }),
          h('button', {
            type: 'button',
            className: 'kk-action kk-action-success',
            onClick: () => { void submitAdd() },
          }, '添加'))
        : null

      if (snapshot.loading) {
        return h('div', { className: 'kk-panel' }, h(Styles), header, addForm,
          h('p', { className: 'kk-empty kk-dim' }, '正在读记账文件…'))
      }

      const groups = Array.isArray(snapshot.groups) ? snapshot.groups : []
      const banners = []
      if (snapshot.guidance) {
        banners.push(h('div', { key: 'guide', className: 'kk-banner' }, snapshot.guidance))
      }
      if (snapshot.bridgeError) {
        banners.push(h('div', { key: 'bridge', className: 'kk-banner kk-banner-warn' },
          `连不上 Katheryne 服务：${snapshot.bridgeError}`))
      }

      const empty = groups.length === 0

      const renderExtract = () => {
        const extract = snapshot.extract
        if (!extract) return null
        const projects = Array.isArray(extract.projects) ? extract.projects : []
        const error = extract.error || extract.settingsError
        if (projects.length === 0 && !error) return null
        return h('section', { key: 'extract', className: 'kk-extract' },
          h('div', { className: 'kk-extract-head' },
            h('h3', { className: 'kk-extract-title' }, '自动抽取'),
            h('span', { className: 'kk-extract-hint' },
              '默认关闭。开启后会用模型读这个项目的对话，花少量额度；当前对话每次回复后整理，别的对话约 5 分钟一次。')),
          extract.running ? h('p', { className: 'kk-extract-hint' }, '正在整理…') : null,
          error ? h('p', { className: 'kk-warn' }, error) : null,
          projects.map(project => h('div', { key: project.key, className: 'kk-extract-row' },
            h('span', { className: 'kk-extract-name' }, project.name),
            h('span', { className: 'kk-extract-meta' },
              `${project.sessions} 个对话${project.current ? ' · 当前' : ''}`),
            project.enabled
              ? h('span', { className: 'kk-actions' },
                actionButton('run', '现在整理', () => { void setProjectExtract(project.key, 'run') }),
                actionButton('off', '关闭', () => { void setProjectExtract(project.key, 'disable') }))
              : confirmExtract === project.key
                ? h('span', { className: 'kk-actions' },
                  h('span', { className: 'kk-extract-confirm' }, '会用模型读对话，花少量额度。'),
                  actionButton('confirm', '确认开启', () => {
                    void setProjectExtract(project.key, 'enable').then(ok => {
                      if (ok) setConfirmExtract('')
                    })
                  }, 'success'),
                  actionButton('cancel', '取消', () => setConfirmExtract('')))
                : actionButton('on', '开启', () => setConfirmExtract(project.key)))),
          h('p', { className: 'kk-foot' },
            `写在 ${extract.filePath || '~/.katheryne/extract-dsh.json'}；抽出来的条目算新事项。`))
      }

      return h('div', { className: 'kk-panel' },
        h(Styles),
        header,
        addForm,
        banners,
        snapshot.bridgeError && empty
          ? h('button', { type: 'button', className: 'kk-action', onClick: () => { void refresh() } }, '重试')
          : null,
        empty && !snapshot.guidance && !snapshot.bridgeError
          ? h('div', { className: 'kk-empty' }, h('p', null, '现在没有需要你处理的事。'))
          : null,
        groups.map(renderGroup),
        renderExtract(),
        snapshot.ignored?.length
          ? h('p', { className: 'kk-foot' }, `忽略了 ${snapshot.ignored.length} 条认不出的记录（缺编号、标题或类别）。`)
          : null)
    }

    function GuideIcon() {
      return h('svg', {
        width: 18,
        height: 18,
        viewBox: '0 0 36 36',
        fill: 'none',
        'aria-hidden': true,
      },
      h('path', { d: 'M8.5 11.5l2.1 2.1 4.3-4.3', stroke: '#2F9E63', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      h('path', { d: 'M19 11.8h8.5', stroke: '#3B6FD4', strokeWidth: 2.2, strokeLinecap: 'round' }),
      h('path', { d: 'M8.5 19.5l2.1 2.1 4.3-4.3', stroke: '#2F9E63', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      h('path', { d: 'M19 19.8h8.5', stroke: '#3B6FD4', strokeWidth: 2.2, strokeLinecap: 'round' }),
      h('circle', { cx: 12.2, cy: 27.1, r: 2.2, stroke: '#3B6FD4', strokeWidth: 1.8 }),
      h('path', { d: 'M19 27.3h8.5', stroke: '#3B6FD4', strokeWidth: 2.2, strokeLinecap: 'round' }))
    }

    function apply(ctx) {
      ctxRef = ctx

      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: ID,
        kind: KIND,
        priority: 'extension',
        title: () => 'Katheryne',
        guide: [{
          id: 'katheryne',
          order: 20,
          title: () => 'Katheryne',
          description: () => '需要你本人处理的事',
          icon: GuideIcon,
        }],
      }), 'katheryne: right sidebar tab')

      ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: ID,
      }, Panel))

      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock',
        id: 'katheryne-band',
        order: 10,
      }, Band))

      ctx.effect(() => {
        void refresh()
        const timer = setInterval(() => { void refresh() }, POLL_MS)
        return () => { clearInterval(timer) }
      }, 'katheryne: poll')
    }

    return {
      inject: ['slots', 'sidebarRight', 'sidebarRightTabs'],
      apply,
    }
  },
})
