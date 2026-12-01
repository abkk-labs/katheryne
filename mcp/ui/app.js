import { App } from '@modelcontextprotocol/ext-apps'

const KIND_TITLE = { ask: '要问 / 回复', decide: '要你定', later: '到时点头' }
const DONE_PREVIEW = 5
const POLL_MS = 15_000

const app = new App(
  { name: 'Katheryne', version: '0.2.0' },
  { availableDisplayModes: ['inline', 'fullscreen'] },
)

const ui = {
  view: null,
  hostName: '',
  extractAvailable: false,
  extract: null,
  extractOpen: false,
  confirmProject: null,
  collapsed: new Set(),
  showAllDone: new Set(),
  expandedForward: new Set(),
  replyOpen: null,
  replyDrafts: new Map(),
  drafting: new Set(),
  adding: false,
  busy: false,
  notice: '',
}

const root = document.getElementById('app')
const toastEl = document.getElementById('toast')
let toastTimer

function toast(text) {
  if (!text) return
  toastEl.textContent = text
  toastEl.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200)
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
}

function isHttp(url) {
  return /^https?:\/\//i.test(url)
}

/** 够用的 Markdown：段落、换行、粗体、行内代码、[文字](http 链接)、裸链接。 */
function markdown(text) {
  const inline = line => {
    let out = esc(line)
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>')
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label, url) => `<a href="#" data-href="${url}">${label}</a>`)
    out = out.replace(/(^|[\s(（])(https?:\/\/[^\s<)）]+)/g, (_m, pre, url) => `${pre}<a href="#" data-href="${url}">${url}</a>`)
    return out
  }
  return String(text)
    .split(/\n{2,}/)
    .map(block => `<p>${block.split('\n').map(inline).join('<br>')}</p>`)
    .join('')
}

function domainOf(url) {
  try { return new URL(url).hostname } catch { return url }
}

function payloadOf(result) {
  const data = result?.structuredContent
  if (data && data.view) {
    ui.view = data.view
    if (data.hostName) ui.hostName = data.hostName
    ui.extractAvailable = data.extractAvailable === true
  }
  if (data && data.extract) ui.extract = data.extract
  return data
}

async function call(name, args = {}) {
  ui.busy = true
  try {
    const result = await app.callServerTool({ name, arguments: args })
    const data = payloadOf(result)
    const text = result?.content?.find(part => part.type === 'text')?.text
    if (result?.isError) throw new Error(text || '没办成')
    return { data, text }
  } finally {
    ui.busy = false
  }
}

async function refresh() {
  try {
    await call('katheryne_state')
    render()
  } catch (error) {
    ui.notice = `刷新失败：${error.message}`
    render()
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      await call('katheryne_copy', { text })
      return true
    } catch {
      return false
    }
  }
}

async function act(item, action) {
  try {
    const { data, text } = await call('katheryne_act', { action, id: item.id, source: item.sourceKey })
    const result = data?.result
    if (result && !result.ok) toast(result.error)
    else toast(result?.message || text)
  } catch (error) {
    toast(error.message)
  }
  render()
}

async function sendReply(item, text) {
  const body = text.trim()
  if (!body) { toast('先写点什么'); return }
  try {
    const { data } = await call('katheryne_reply', { id: item.id, text: body, source: item.sourceKey })
    const result = data?.result
    if (!result?.ok) {
      // 事件没写进去：复制原文，输入框里的字留着（spec 第 3 节）。
      if (result?.copy && result.replyMessage) {
        const copied = await copyText(result.replyMessage)
        toast(copied ? result.error : `没写进记账文件，请把这段话转给${result.owner}：${result.replyMessage}`)
      } else {
        toast(result?.error || '没记下，请重试')
      }
      render()
      return
    }
    toast(result.message)
    ui.replyDrafts.delete(item.uid)
    ui.replyOpen = null
  } catch (error) {
    toast(error.message)
  }
  render()
}

async function draftForward(item) {
  ui.drafting.add(item.uid)
  render()
  try {
    const { data } = await call('katheryne_draft', { id: item.id, source: item.sourceKey })
    const result = data?.result
    toast(result?.ok ? result.message : (result?.error || '没起草成'))
    if (result?.ok) ui.expandedForward.add(item.uid)
  } catch (error) {
    toast(error.message)
  } finally {
    ui.drafting.delete(item.uid)
  }
  render()
}

async function extractCall(args) {
  try {
    const { data } = await call('katheryne_extract', args)
    if (data?.result?.message) toast(data.result.message)
  } catch (error) {
    toast(error.message)
  }
  render()
}

async function addItem(kind, title) {
  if (!title.trim()) { toast('先写一句话'); return }
  try {
    const { data } = await call('katheryne_add', { kind, title })
    const result = data?.result
    if (!result?.ok) { toast(result?.error || '没加上'); return }
    toast(result.message)
    ui.adding = false
  } catch (error) {
    toast(error.message)
  }
  render()
}

function itemKey(item) {
  return item.uid
}

function waitingHtml(item) {
  if (item.kind !== 'ask' || !(item.waitingDays >= 1)) return ''
  return `<span class="wait${item.waitingDays >= 3 ? ' warn' : ''}">已等 ${item.waitingDays} 天</span>`
}

function fieldsHtml(item, collapsed) {
  const rows = []
  const field = (label, value) => value ? `<div class="field"><span class="k">${label}</span>${esc(value)}</div>` : ''
  if (item.kind === 'ask') {
    rows.push(field('找：', item.who))
  }
  if (item.background) rows.push(`<div class="field md">${markdown(item.background)}</div>`)
  if (item.kind === 'ask') rows.push(field('要对方回：', item.expect))
  if (item.kind === 'decide') {
    rows.push(field('可选：', item.options))
    rows.push(field('建议：', item.suggestion))
  }
  if (item.kind === 'later') {
    rows.push(field('什么时候：', item.when))
    rows.push(field('为什么要你点头：', item.why))
  }
  if (!collapsed) {
    const links = (item.links || []).filter(link => isHttp(link.url))
    if (links.length) {
      rows.push(`<div class="field links">${links.map(link => `<a href="#" data-href="${esc(link.url)}">${esc(link.label || domainOf(link.url))}</a>`).join('')}</div>`)
    }
    if (item.kind === 'ask' && item.forward) {
      const expanded = ui.expandedForward.has(itemKey(item))
      const long = item.forward.length > 80 || item.forward.includes('\n')
      rows.push(`<div class="forward${long && !expanded ? ' clamp' : ''}">${esc(item.forward)}</div>`)
      if (long) rows.push(`<button class="link" data-op="forward" data-uid="${esc(item.uid)}">${expanded ? '收起' : '展开全文'}</button>`)
    }
  }
  return rows.filter(Boolean).join('')
}

function actionsHtml(item) {
  const b = (op, label, primary) => `<button${primary ? ' class="primary"' : ''} data-op="${op}" data-uid="${esc(item.uid)}">${label}</button>`
  const out = []
  if (item.kind === 'ask' && item.forward) out.push(b('copy', '复制转发'))
  if (item.kind === 'decide' && item.suggestion) out.push(b('adopt', '采纳建议', true))
  out.push(b('done', '完成'))
  out.push(b('dismiss', '忽略'))
  if (item.canReply) out.push(b('reply', '回复'))
  if (item.canDraft) {
    out.push(ui.drafting.has(item.uid)
      ? '<button disabled>正在起草…</button>'
      : b('draft', '起草转发'))
  }
  return `<div class="actions">${out.join('')}</div>`
}

function itemHtml(item) {
  const collapsed = ui.collapsed.has(itemKey(item))
  const reply = ui.replyOpen === item.uid
    ? `<div class="reply"><textarea data-reply="${esc(item.uid)}" placeholder="写给${esc(item.sourceOwner || item.sourceName)}的话">${esc(ui.replyDrafts.get(item.uid) ?? '')}</textarea><button class="primary" data-op="send" data-uid="${esc(item.uid)}">发送</button></div>`
    : ''
  return `<div class="item ${esc(item.kind)}">
    <div class="head" data-op="toggle" data-uid="${esc(item.uid)}">
      <span class="id">${esc(item.id)}</span>
      ${item.isNew ? '<span class="badge">新</span>' : ''}
      <span class="title">${esc(item.title)}</span>
      ${waitingHtml(item)}
    </div>
    <div class="fields">${fieldsHtml(item, collapsed)}</div>
    ${actionsHtml(item)}
    ${reply}
  </div>`
}

function doneHtml(group) {
  if (!group.done.length) return ''
  const all = ui.showAllDone.has(group.key)
  const list = all ? group.done : group.done.slice(0, DONE_PREVIEW)
  const rows = list.map(item => {
    const note = item.closedText || item.doneNote || ''
    const undo = item.canUndo
      ? `<button class="link" data-op="undo" data-uid="${esc(item.uid)}">撤销</button>`
      : ''
    const pending = item.syncPending ? `<span class="pending">等${esc(group.owner || '记账对话')}同步</span>` : ''
    return `<div class="done-row"><span class="id">${esc(item.id)}</span><span class="title">${esc(item.title)}</span><span class="note">${esc(note)}</span>${pending}${undo}</div>`
  }).join('')
  const more = group.done.length > DONE_PREVIEW
    ? `<button class="link" data-op="alldone" data-key="${esc(group.key)}">${all ? '收起' : `展开全部（${group.done.length}）`}</button>`
    : ''
  return `<h3>最近已办完</h3>${rows}${more}`
}

function groupHtml(group) {
  const sub = []
  if (group.doc && isHttp(group.doc.url)) sub.push(`<a href="#" data-href="${esc(group.doc.url)}">${esc(group.doc.label || domainOf(group.doc.url))}</a>`)
  if (group.stale) sub.push('超过 24 小时没更新，可能没在同步')
  if (group.writing) sub.push('记账文件正在写，先显示上次的内容')
  if (group.selfMaintained) sub.push('自动抽取，插件直接维护这份')
  const sections = ['ask', 'decide', 'later']
    .filter(kind => group.open[kind].length)
    .map(kind => `<h3>${KIND_TITLE[kind]}</h3>${group.open[kind].map(itemHtml).join('')}`)
    .join('')
  const error = group.error ? `<div class="error">${esc(group.error.message)}</div>` : ''
  const warning = group.stateWarning ? `<div class="error">${esc(group.stateWarning)}</div>` : ''
  const empty = !sections && !group.done.length && !group.error ? '<div class="empty">没有在等你处理的事</div>' : ''
  return `<div class="group">
    <h2>${esc(group.name)}${sub.length ? `<span class="sub">${sub.join(' · ')}</span>` : ''}</h2>
    ${error}${warning}${sections}${empty}${doneHtml(group)}
  </div>`
}

function bandHtml(view) {
  const band = view.band
  if (!band.visible) return '<span class="band">Katheryne  没有在等你处理的事</span>'
  const match = band.text.match(/^(.*?)(  最久等 \d+ 天)?$/)
  return `<span class="band${band.warn ? ' warn' : ''}">${esc(match[1])}${match[2] ? `<span class="oldest">${esc(match[2])}</span>` : ''}</span>`
}

function timeText(ms) {
  if (!ms) return ''
  const date = new Date(ms)
  return `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function shortPath(path) {
  const parts = String(path).split('/').filter(Boolean)
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path
}

/** 自动抽取：按项目开关（打开前提示花额度）、换模型、立刻整理（spec 第 8 节）。 */
function extractHtml() {
  if (!ui.extractOpen) return ''
  const x = ui.extract
  if (!x) return '<div class="extract"><div class="empty">正在读项目列表…</div></div>'
  const rows = x.projects.map(project => {
    const key = esc(project.cwd)
    let control
    if (project.enabled) control = `<button data-op="xoff" data-cwd="${key}">关闭</button>`
    else if (ui.confirmProject === project.cwd) control = `<span class="warn-text">${esc(x.notice)}</span> <button class="primary" data-op="xconfirm" data-cwd="${key}">确认打开</button> <button data-op="xcancel">取消</button>`
    else control = `<button data-op="xon" data-cwd="${key}">打开</button>`
    return `<div class="project-row${project.enabled ? ' on' : ''}"><span class="project" title="${key}">${esc(shortPath(project.cwd))}</span><span class="note">${project.threads ? `${project.threads} 个对话` : ''}${project.updatedAtMs ? ` · ${timeText(project.updatedAtMs)}` : ''}</span><span class="ctl">${control}</span></div>`
  }).join('')
  const last = x.lastRun
    ? `<div class="note">上次整理 ${timeText(x.lastRun.at)}：${x.lastRun.ok ? `新增 ${x.lastRun.added ?? 0} 项，办完 ${x.lastRun.closed ?? 0} 项` : esc(x.lastRun.error ?? '失败')}</div>`
    : ''
  return `<div class="extract">
    <h3>自动抽取</h3>
    <div class="note">用模型读本机 ${esc(ui.hostName || '宿主')} 的对话，把要你本人出面的事写进 ${esc(shortPath(x.ledgerPath))}。默认关闭，按项目打开；${esc(x.notice)}。</div>
    ${x.error ? `<div class="error">${esc(x.error)}</div>` : ''}
    <div class="projects">${rows || '<div class="empty">还没有对话记录</div>'}</div>
    <div class="add"><span class="note">模型</span><input id="x-model" placeholder="${esc(x.defaultModel)}（默认，最便宜的一档）" value="${esc(x.model ?? '')}"><button data-op="xmodel">保存</button><button data-op="xrun">现在整理一遍</button></div>
    ${last}
  </div>`
}

function render() {
  const view = ui.view
  if (!view) return
  const hasNew = view.newItemUids && view.newItemUids.length > 0
  const top = `<div class="top">
    ${bandHtml(view)}
    <button data-op="refresh">刷新</button>
    <button data-op="add">＋ 加一条</button>
    ${ui.extractAvailable ? `<button data-op="extract"${ui.extractOpen ? ' class="primary"' : ''}>自动抽取</button>` : ''}
    ${canFullscreen() ? '<button data-op="fullscreen">放到侧边</button>' : ''}
  </div>`
  const newLine = hasNew ? `<div class="newline">${esc(view.band.newText)}　<button class="link" data-op="ackall">知道了</button></div>` : ''
  const add = ui.adding
    ? `<div class="add"><select id="add-kind"><option value="ask">要问</option><option value="decide">要你定</option><option value="later">到时点头</option></select><input id="add-title" placeholder="写一句话，回车添加"><button class="primary" data-op="addsave">添加</button><button data-op="addcancel">取消</button></div>`
    : ''
  const guidance = view.guidance ? `<div class="notice">${esc(view.guidance)}</div>` : ''
  const notice = ui.notice ? `<div class="error">${esc(ui.notice)}</div>` : ''
  const groups = view.groups.map(groupHtml).join('')
  root.innerHTML = `${top}${newLine}${add}${extractHtml()}${guidance}${notice}${groups}`
  ui.notice = ''
  if (ui.adding) document.getElementById('add-title')?.focus()
  if (ui.replyOpen) root.querySelector(`[data-reply="${CSS.escape(ui.replyOpen)}"]`)?.focus()
}

function findItem(uid) {
  return ui.view?.items.find(item => item.uid === uid)
}

function canFullscreen() {
  const ctx = app.getHostContext()
  const modes = ctx?.availableDisplayModes
  return Array.isArray(modes) && modes.includes('fullscreen') && ctx?.displayMode !== 'fullscreen'
}

root.addEventListener('click', async event => {
  const link = event.target.closest('[data-href]')
  if (link) {
    event.preventDefault()
    const url = link.getAttribute('data-href')
    if (isHttp(url)) app.openLink({ url }).catch(() => window.open(url, '_blank', 'noopener'))
    return
  }
  const el = event.target.closest('[data-op]')
  if (!el || ui.busy) return
  const op = el.getAttribute('data-op')
  const item = findItem(el.getAttribute('data-uid'))
  switch (op) {
    case 'toggle': {
      const key = itemKey(item)
      if (ui.collapsed.has(key)) ui.collapsed.delete(key)
      else ui.collapsed.add(key)
      // 点开或收起一条，就算看过（spec 第 5 节）。
      if (item.isNew) await act(item, 'ack')
      else render()
      break
    }
    case 'forward': {
      const key = itemKey(item)
      if (ui.expandedForward.has(key)) ui.expandedForward.delete(key)
      else ui.expandedForward.add(key)
      render()
      break
    }
    case 'copy':
      toast(await copyText(item.forward) ? '已复制转发原文' : '复制失败，请手动选中复制')
      break
    case 'done':
    case 'dismiss':
    case 'adopt':
    case 'undo':
      await act(item, op)
      break
    case 'reply':
      ui.replyOpen = ui.replyOpen === item.uid ? null : item.uid
      render()
      break
    case 'send': {
      const box = root.querySelector(`[data-reply="${CSS.escape(item.uid)}"]`)
      await sendReply(item, box?.value ?? '')
      break
    }
    case 'draft':
      await draftForward(item)
      break
    case 'extract':
      ui.extractOpen = !ui.extractOpen
      ui.confirmProject = null
      if (ui.extractOpen) await extractCall({ action: 'status' })
      else render()
      break
    case 'xon':
      ui.confirmProject = el.getAttribute('data-cwd')
      render()
      break
    case 'xcancel':
      ui.confirmProject = null
      render()
      break
    case 'xconfirm':
      ui.confirmProject = null
      await extractCall({ action: 'enable', cwd: el.getAttribute('data-cwd') })
      break
    case 'xoff':
      await extractCall({ action: 'disable', cwd: el.getAttribute('data-cwd') })
      break
    case 'xmodel':
      await extractCall({ action: 'model', model: document.getElementById('x-model')?.value ?? '' })
      break
    case 'xrun':
      toast('正在整理，可能要一两分钟…')
      await extractCall({ action: 'run' })
      await refresh()
      break
    case 'alldone': {
      const key = el.getAttribute('data-key')
      if (ui.showAllDone.has(key)) ui.showAllDone.delete(key)
      else ui.showAllDone.add(key)
      render()
      break
    }
    case 'ackall':
      try {
        await call('katheryne_act', { action: 'ackAll' })
      } catch (error) {
        toast(error.message)
      }
      render()
      break
    case 'refresh':
      await refresh()
      toast('已刷新')
      break
    case 'add':
      ui.adding = !ui.adding
      render()
      break
    case 'addcancel':
      ui.adding = false
      render()
      break
    case 'addsave':
      await addItem(document.getElementById('add-kind').value, document.getElementById('add-title').value)
      break
    case 'fullscreen':
      app.requestDisplayMode({ mode: 'fullscreen' }).then(render).catch(() => toast('这里不能放到侧边'))
      break
  }
})

root.addEventListener('input', event => {
  const uid = event.target.getAttribute?.('data-reply')
  if (uid) ui.replyDrafts.set(uid, event.target.value)
})

root.addEventListener('keydown', event => {
  if (event.target.id === 'add-title' && event.key === 'Enter' && !event.isComposing) {
    event.preventDefault()
    void addItem(document.getElementById('add-kind').value, event.target.value)
  }
})

function applyTheme(ctx) {
  const theme = ctx?.theme
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme
}

app.ontoolresult = params => {
  payloadOf(params)
  render()
}
app.onhostcontextchanged = params => {
  applyTheme(params)
  render()
}

await app.connect()
applyTheme(app.getHostContext())
setInterval(() => {
  if (document.visibilityState === 'visible' && !ui.busy) void refresh()
}, POLL_MS)
if (!ui.view) void refresh()
