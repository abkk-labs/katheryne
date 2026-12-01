/**
 * Katheryne 的纯规则：解析记账文件、算视图、规划事件。
 *
 * 这里不碰文件、不碰时钟、不碰网络；Host 半负责读文件/追加事件，
 * 测试可以直接拿 fixtures 调这些函数。
 */

export const DAY = 24 * 60 * 60 * 1000

/** 三类事项。其它值整条忽略。 */
export const KINDS = ['ask', 'decide', 'later']

/** 面板里的小标题。 */
export const KIND_TITLE = {
  ask: '要问 / 回复',
  decide: '要你定',
  later: '到时点头',
}

/** 新事项提醒里的类别名。 */
export const KIND_NAME = {
  ask: '要问',
  decide: '要你定',
  later: '到时点头',
}

/** 横条里的类别名和顺序（要你定 → 要问 → 到时）。 */
export const BAND_NAMES = [
  ['decide', '要你定'],
  ['ask', '要问'],
  ['later', '到时'],
]

const HTTP_URL = /^https?:\/\//i

/** 只认非空字符串。 */
export function asText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** ISO 时间转毫秒；认不出返回 undefined。 */
export function parseTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

/** 链接的默认显示名：域名（带端口）。 */
export function linkLabel(url) {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

/** 合法的 http(s) 链接。 */
export function isHttpUrl(value) {
  if (typeof value !== 'string' || !HTTP_URL.test(value)) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** 顶层 doc：{label?, url} 或网址字符串。 */
export function normalizeDoc(value) {
  if (typeof value === 'string') {
    return isHttpUrl(value) ? { url: value, label: linkLabel(value) } : undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const url = asText(value.url)
  if (!url || !isHttpUrl(url)) return undefined
  const label = asText(value.label) ?? linkLabel(url)
  return { url, label }
}

/** 条目 links：字符串或 {label?, url}。 */
export function normalizeLinks(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const raw of value) {
    if (typeof raw === 'string') {
      if (isHttpUrl(raw)) out.push({ url: raw, label: linkLabel(raw) })
      continue
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const url = asText(raw.url)
    if (!url || !isHttpUrl(url)) continue
    const label = asText(raw.label) ?? linkLabel(url)
    out.push({ url, label })
  }
  return out
}

/**
 * 把一条原始条目转成内部结构；认不出返回 undefined（整条忽略）。
 * @param {unknown} raw
 * @param {number} index
 */
export function normalizeItem(raw, index) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ignored: { reason: 'not-object' } }
  }
  const id = asText(raw.id)
  if (!id) return { ignored: { reason: 'id' } }
  const kind = raw.kind
  if (!KINDS.includes(kind)) return { ignored: { id, reason: 'kind' } }
  const title = asText(raw.title)
  if (!title) return { ignored: { id, reason: 'title' } }

  const status = raw.status === 'done' ? 'done' : 'open'
  const sinceMs = parseTime(raw.since) ?? parseTime(raw.createdAt)
  const doneAtMs = parseTime(raw.doneAt)

  const item = {
    id,
    kind,
    title,
    status,
    index,
    links: normalizeLinks(raw.links),
    sinceMs,
    doneAtMs,
  }
  for (const field of [
    'who', 'background', 'expect', 'forward', 'options', 'suggestion',
    'when', 'why', 'doneNote', 'doneAt', 'since', 'createdAt',
  ]) {
    const text = asText(raw[field])
    if (text !== undefined) item[field] = text
  }
  return { item }
}

/**
 * 解析记账文件。抛错表示 JSON 坏了；条目级的问题只进 ignored。
 * @param {string | unknown} source
 */
export function parseLedger(source) {
  const value = typeof source === 'string' ? JSON.parse(source.replace(/^\uFEFF/, '')) : source
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('记账文件顶层不是对象')
  }
  const rawItems = Array.isArray(value.items) ? value.items : []
  const items = []
  const ignored = []
  const seen = new Set()
  for (let index = 0; index < rawItems.length; index += 1) {
    const result = normalizeItem(rawItems[index], index)
    if (!result.item) {
      ignored.push(result.ignored)
      continue
    }
    if (seen.has(result.item.id)) {
      ignored.push({ id: result.item.id, reason: 'duplicate' })
      continue
    }
    seen.add(result.item.id)
    items.push(result.item)
  }
  const updatedAt = asText(value.updatedAt)
  return {
    updatedAt,
    updatedAtMs: parseTime(updatedAt),
    owner: asText(value.owner),
    ownerSession: asText(value.ownerSession),
    doc: normalizeDoc(value.doc),
    items,
    ignored,
  }
}

/** 空状态：seen 为 undefined 表示还没跑过第一次。 */
export function emptyState() {
  return {
    version: 1,
    seen: undefined,
    firstSeen: {},
    fresh: {},
    marks: {},
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 读回来的状态做一遍防御性归一。 */
export function normalizeState(raw) {
  if (!isRecord(raw)) return emptyState()
  const state = emptyState()
  if (Array.isArray(raw.seen)) {
    state.seen = raw.seen.filter(id => typeof id === 'string')
  }
  if (isRecord(raw.firstSeen)) {
    for (const [id, at] of Object.entries(raw.firstSeen)) {
      if (typeof at === 'number' && Number.isFinite(at)) state.firstSeen[id] = at
    }
  }
  if (isRecord(raw.fresh)) {
    for (const [id, at] of Object.entries(raw.fresh)) {
      if (typeof at === 'number' && Number.isFinite(at)) state.fresh[id] = at
    }
  }
  if (isRecord(raw.marks)) {
    for (const [id, mark] of Object.entries(raw.marks)) {
      if (!isRecord(mark)) continue
      if (mark.action !== 'done' && mark.action !== 'dismiss') continue
      if (typeof mark.at !== 'number' || !Number.isFinite(mark.at)) continue
      const next = { action: mark.action, at: mark.at }
      const note = asText(mark.note)
      if (note !== undefined) next.note = note
      state.marks[id] = next
    }
  }
  return state
}

/** 按码点截断；超长加省略号。 */
export function clip(text, max) {
  if (typeof text !== 'string') return ''
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`
}

export function emptyView({
  configured = true,
  ledgerPath = '',
  guidance = undefined,
  error = null,
  writing = false,
  missing = false,
} = {}) {
  return {
    configured,
    ledgerPath,
    guidance,
    error,
    writing,
    missing,
    stale: false,
    owner: undefined,
    ownerSession: undefined,
    doc: undefined,
    updatedAt: undefined,
    items: [],
    groups: { ask: [], decide: [], later: [], done: [] },
    counts: { ask: 0, decide: 0, later: 0 },
    band: { visible: false, text: '', warn: false, oldest: 0, newText: '' },
    firstRun: false,
    newItems: [],
    notice: null,
    adoptable: [],
    ignored: [],
    localMarked: [],
    now: 0,
  }
}

/**
 * 从解析后的记账文件和本地状态算出界面视图。
 * 返回 { state: 新状态, view }；不修改传入的 state。
 *
 * @param {object} args
 * @param {ReturnType<typeof parseLedger>} args.parsed
 * @param {ReturnType<typeof emptyState>} args.state
 * @param {number} args.now
 * @param {object} [args.meta] configured / ledgerPath / error / writing / missing
 */
export function computeView({ parsed, state, now, meta = {} }) {
  const next = normalizeState(state)
  const items = parsed.items
  const byId = new Map(items.map(item => [item.id, item]))
  const firstRun = next.seen === undefined
  const allIds = items.map(item => item.id)

  if (firstRun) {
    // 第一次运行：当时已有的条目全部记为见过，不提醒。
    next.seen = [...allIds]
  } else {
    const known = new Set(next.seen)
    const fresh = { ...next.fresh }
    for (const item of items) {
      if (item.status !== 'open') continue
      if (known.has(item.id)) continue
      if (fresh[item.id] === undefined) fresh[item.id] = now
    }
    next.fresh = fresh
    next.seen = [...new Set([...next.seen, ...allIds])]
  }

  // since 没写：从第一次读到这一条算起，之后不变。
  const firstSeen = {}
  for (const item of items) {
    if (item.sinceMs !== undefined) continue
    const previous = next.firstSeen[item.id]
    firstSeen[item.id] = typeof previous === 'number' ? previous : now
  }
  next.firstSeen = firstSeen

  // 记账文件里已经办完、或者已经拿掉的条目，本地标记就不用留了。
  const marks = {}
  for (const [id, mark] of Object.entries(next.marks)) {
    const item = byId.get(id)
    if (!item || item.status === 'done') continue
    marks[id] = mark
  }
  next.marks = marks

  // 「新」只留给还开着、没被本地标记、24 小时内的条目。
  const fresh = {}
  for (const [id, at] of Object.entries(next.fresh)) {
    const item = byId.get(id)
    if (!item || item.status !== 'open' || marks[id]) continue
    if (now - at >= DAY) continue
    fresh[id] = at
  }
  next.fresh = fresh

  const viewItems = items.map(item => {
    const mark = marks[item.id]
    const isOpen = item.status === 'open' && !mark
    const sinceMs = item.sinceMs ?? next.firstSeen[item.id]
    const waitingDays = sinceMs !== undefined && sinceMs <= now
      ? Math.floor((now - sinceMs) / DAY)
      : 0
    const isNew = isOpen && fresh[item.id] !== undefined
    const doneAt = item.status === 'done' ? (item.doneAtMs ?? 0) : (mark?.at ?? 0)
    const syncPending = mark !== undefined
    const closedText = item.status === 'done'
      ? item.doneNote
      : mark
        ? (mark.note ?? `已标记${mark.action === 'done' ? '完成' : '忽略'}`)
        : undefined
    return {
      id: item.id,
      kind: item.kind,
      title: item.title,
      status: item.status,
      isOpen,
      isNew,
      index: item.index,
      who: item.who,
      background: item.background,
      expect: item.expect,
      forward: item.forward,
      options: item.options,
      suggestion: item.suggestion,
      when: item.when,
      why: item.why,
      links: item.links,
      since: item.since,
      sinceMs,
      waitingDays,
      waitingWarn: item.kind === 'ask' && waitingDays >= 3,
      doneAt,
      doneNote: item.doneNote,
      closedText,
      syncPending,
      mark: mark ? { action: mark.action, at: mark.at, note: mark.note } : undefined,
    }
  })

  const groups = {
    ask: viewItems.filter(item => item.isOpen && item.kind === 'ask'),
    decide: viewItems.filter(item => item.isOpen && item.kind === 'decide'),
    later: viewItems.filter(item => item.isOpen && item.kind === 'later'),
    done: viewItems
      .filter(item => item.status === 'done' || item.syncPending)
      .sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0) || a.index - b.index),
  }
  const counts = {
    ask: groups.ask.length,
    decide: groups.decide.length,
    later: groups.later.length,
  }
  const openItems = [...groups.decide, ...groups.ask, ...groups.later]
    .sort((a, b) => a.index - b.index)

  const parts = []
  for (const [kind, name] of BAND_NAMES) {
    if (counts[kind] > 0) parts.push(`${name} ${counts[kind]}`)
  }
  const oldest = Math.max(0, ...openItems.map(item => item.waitingDays))
  const bandVisible = parts.length > 0
  const bandText = bandVisible
    ? `Katheryne  ${parts.join(' · ')}${oldest > 0 ? `  最久等 ${oldest} 天` : ''}`
    : ''

  const newOnes = openItems.filter(item => item.isNew)
  const newText = newOnes.length === 0
    ? ''
    : newOnes.length === 1
      ? `新：${clip(newOnes[0].title, 40)}`
      : `新 ${newOnes.length} 条：${clip(newOnes[0].title, 16)} 等`

  let notice = null
  if (newOnes.length === 1) {
    const item = newOnes[0]
    const from = parsed.owner ? `　来自${parsed.owner}` : ''
    notice = `Katheryne 新事项（${KIND_NAME[item.kind]}）：${clip(item.title, 40)}${from}`
  } else if (newOnes.length > 1) {
    const titles = newOnes.slice(0, 3).map(item => clip(item.title, 16)).join('、')
    notice = `Katheryne 新增 ${newOnes.length} 条：${titles}${newOnes.length > 3 ? '…' : ''}`
  }

  const stale = parsed.updatedAtMs !== undefined && now - parsed.updatedAtMs > DAY
  const configured = meta.configured !== false
  const view = {
    configured,
    ledgerPath: meta.ledgerPath ?? '',
    guidance: meta.guidance,
    error: meta.error ?? null,
    writing: meta.writing === true,
    missing: meta.missing === true,
    stale,
    owner: parsed.owner,
    ownerSession: parsed.ownerSession,
    doc: parsed.doc,
    updatedAt: parsed.updatedAt,
    items: viewItems,
    groups,
    counts,
    band: { visible: bandVisible, text: bandText, warn: oldest >= 3, oldest, newText },
    firstRun,
    newItems: newOnes.map(item => item.id),
    notice,
    adoptable: groups.decide.filter(item => item.suggestion !== undefined).map(item => item.id),
    ignored: parsed.ignored.map(entry => ({ id: entry.id, reason: entry.reason })),
    localMarked: viewItems.filter(item => item.syncPending).map(item => item.id),
    now,
  }
  return { state: next, view }
}

/**
 * 判断坏 JSON 是「正在写」还是「真坏了」。
 * 30 秒内刚改过：当作正在写，沿用上次内容、不报错；超过 30 秒还是坏才报错。
 * @param {{ now: number, mtimeMs?: number, failed: boolean }} args
 */
export function classifyRead({ now, mtimeMs, failed }) {
  if (!failed) return { mode: 'ok' }
  if (typeof mtimeMs === 'number' && now - mtimeMs <= 30_000) {
    return { mode: 'writing' }
  }
  return { mode: 'error' }
}

/**
 * 规划一个界面动作。只算出事件和新状态，写文件由 Host 做。
 * 写失败时 Host 不会采用这里返回的 state，所以界面不会提前隐藏这一条。
 *
 * @param {object} args
 * @param {ReturnType<typeof parseLedger>} args.parsed
 * @param {ReturnType<typeof emptyState>} args.state
 * @param {number} args.now
 * @param {string} args.id
 * @param {'done'|'dismiss'|'undo'|'adopt'|'ack'|'ackAll'} args.action
 */
export function planAction({ parsed, state, now, id, action }) {
  const current = normalizeState(state)
  const item = parsed.items.find(candidate => candidate.id === id)

  if (action === 'ack') {
    const fresh = { ...current.fresh }
    delete fresh[id]
    return { event: null, state: { ...current, fresh } }
  }
  if (action === 'ackAll') {
    return { event: null, state: { ...current, fresh: {} } }
  }
  if (!item) return { error: '找不到这一条' }

  const marks = { ...current.marks }

  if (action === 'done' || action === 'dismiss') {
    if (item.status !== 'open') return { error: '这一条已经办完了' }
    if (marks[id]) return { error: '这一条已经标记过了' }
    const event = { id, action, at: new Date(now).toISOString() }
    marks[id] = { action, at: now }
    return { event, state: { ...current, marks } }
  }

  if (action === 'adopt') {
    if (item.kind !== 'decide') return { error: '只有「要你定」的条目才能采纳建议' }
    if (item.suggestion === undefined) return { error: '这一条没有建议' }
    if (item.status !== 'open') return { error: '这一条已经办完了' }
    if (marks[id]) return { error: '这一条已经标记过了' }
    const note = `按建议：${clip(item.suggestion, 60)}`
    const event = { id, action: 'done', at: new Date(now).toISOString(), note }
    marks[id] = { action: 'done', at: now, note }
    return { event, state: { ...current, marks } }
  }

  if (action === 'undo') {
    if (!marks[id]) return { error: '这一条没有本地标记' }
    const event = { id, action: 'undo', at: new Date(now).toISOString() }
    delete marks[id]
    return { event, state: { ...current, marks } }
  }

  return { error: '不认识的操作' }
}

/** 发给维护方的消息。 */
export function replyText(item, text) {
  return `关于 ${item.id}（${item.title}）：${text}`
}

/** 采纳建议时发给维护方的消息。 */
export function adoptText(item) {
  return `关于 ${item.id}（${item.title}）：我采纳建议——${item.suggestion}`
}

// ---------- 第 7 节：手动添加（~/.katheryne/me.json） ----------

export const ME_OWNER = '我自己'
export const ME_GROUP_NAME = '我加的'
export const MANUAL_PREFIX = { ask: 'Q', decide: 'D', later: 'L' }
export const MANUAL_KEEP_DONE = 7 * DAY

/** 同一份文件里，按同前缀最大数字加 1。 */
export function nextManualId(items, kind) {
  const prefix = MANUAL_PREFIX[kind]
  let max = 0
  for (const item of items) {
    const match = /^([A-Z])-(\d+)$/.exec(String(item?.id ?? ''))
    if (!match || match[1] !== prefix) continue
    max = Math.max(max, Number(match[2]))
  }
  return `${prefix}-${max + 1}`
}

/** 手动添加的标题：空白压成一个空格，最多 80 字。 */
export function collapseManualTitle(title) {
  return clip(String(title ?? '').trim().replace(/\s+/g, ' '), 80)
}

/** 往 me 的 items 数组里追加一条。 */
export function manualAddItems(items, kind, title, now) {
  if (!KINDS.includes(kind)) return { error: '不认识的类型' }
  const clean = collapseManualTitle(title)
  if (!clean) return { error: '先写一句话' }
  const id = nextManualId(items, kind)
  const item = { id, kind, title: clean, since: new Date(now).toISOString(), status: 'open' }
  return { items: [...items, item], item }
}

/** 直接改 me 的 items：完成 / 忽略 / 采纳建议 / 撤销。 */
export function manualMarkItems(items, id, action, now) {
  const index = items.findIndex(item => item !== null && typeof item === 'object' && item.id === id)
  if (index < 0) return { error: '找不到这一条' }
  const item = items[index]

  if (action === 'undo') {
    return {
      items: items.map(candidate => {
        if (candidate !== item) return candidate
        const { doneAt: _doneAt, doneNote: _doneNote, ...rest } = candidate
        return { ...rest, status: 'open' }
      }),
    }
  }

  if (action === 'done' || action === 'dismiss') {
    const doneNote = action === 'done' ? '已完成' : '已忽略'
    return {
      items: items.map(candidate => candidate === item
        ? { ...candidate, status: 'done', doneAt: new Date(now).toISOString(), doneNote }
        : candidate),
    }
  }

  if (action === 'adopt') {
    if (item.kind !== 'decide') return { error: '只有「要你定」的条目才能采纳建议' }
    if (typeof item.suggestion !== 'string' || item.suggestion.trim() === '') {
      return { error: '这一条没有建议' }
    }
    const doneNote = `按建议：${clip(item.suggestion, 60)}`
    return {
      items: items.map(candidate => candidate === item
        ? { ...candidate, status: 'done', doneAt: new Date(now).toISOString(), doneNote }
        : candidate),
    }
  }

  return { error: '不认识的操作' }
}

/** 写 me 文件时顺手删掉办完超过 7 天的条目。 */
export function pruneManualDone(items, now) {
  return items.filter(item => {
    if (item === null || typeof item !== 'object' || item.status !== 'done') return true
    const doneAt = parseTime(item.doneAt)
    if (doneAt === undefined) return true
    return now - doneAt < MANUAL_KEEP_DONE
  })
}

/** me 的显示用状态：全部见过、不产生「新」、不产生本地标记。 */
export function manualState(items) {
  return {
    version: 1,
    seen: items.map(item => item.id),
    firstSeen: {},
    fresh: {},
    marks: {},
  }
}

/** 手动条目不参与新事项提醒。 */
export function formatNewNotice(items) {
  if (items.length === 0) return null
  if (items.length === 1) {
    const item = items[0]
    const from = item.sourceOwner ? `　来自${item.sourceOwner}` : ''
    return `Katheryne 新事项（${KIND_NAME[item.kind]}）：${clip(item.title, 40)}${from}`
  }
  const titles = items.slice(0, 3).map(item => clip(item.title, 16)).join('、')
  return `Katheryne 新增 ${items.length} 条：${titles}${items.length > 3 ? '…' : ''}`
}

/**
 * 把多份来源（记账文件 + me.json）合成界面视图。
 * 每份来源的 items 已经是 computeView 算好的条目。
 *
 * @param {Array<object>} sources
 * @param {{ configured?: boolean, guidance?: string }} [options]
 */
export function mergeSourceViews(sources, options = {}) {
  const groups = []
  const allItems = []

  for (const source of sources) {
    const direct = source.manual === true || source.extract === true
    const items = (source.items ?? []).map(item => ({
      ...item,
      uid: `${source.key}::${item.id}`,
      sourceKey: source.key,
      sourceName: source.name,
      sourceOwner: source.owner,
      manual: source.manual === true,
      extract: source.extract === true,
      direct,
      canReply: !direct,
      canDraft: source.extract === true && item.kind === 'ask' && !item.forward,
      isNew: source.manual === true ? false : item.isNew,
      syncPending: direct ? false : item.syncPending,
      mark: direct ? undefined : item.mark,
    }))
    allItems.push(...items)

    const open = {
      ask: items.filter(item => item.isOpen && item.kind === 'ask'),
      decide: items.filter(item => item.isOpen && item.kind === 'decide'),
      later: items.filter(item => item.isOpen && item.kind === 'later'),
    }
    const done = items
      .filter(item => item.status === 'done' || item.syncPending)
      .sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0) || a.index - b.index)

    // 手动/自动抽取这两份没有条目就不显示；但读不懂时要留一个带错误的组。
    if (direct && items.length === 0 && !source.error) continue

    groups.push({
      key: source.key,
      name: source.name,
      path: source.path,
      owner: source.owner,
      manual: source.manual === true,
      extract: source.extract === true,
      direct,
      doc: source.doc,
      updatedAt: source.updatedAt,
      stale: source.stale === true,
      error: source.error ?? null,
      writing: source.writing === true,
      missing: source.missing === true,
      stateWarning: source.stateWarning,
      items,
      open,
      done,
      hasItems: items.length > 0,
    })
  }

  const counts = { ask: 0, decide: 0, later: 0 }
  for (const group of groups) {
    counts.ask += group.open.ask.length
    counts.decide += group.open.decide.length
    counts.later += group.open.later.length
  }

  const openItems = groups.flatMap(group => [
    ...group.open.decide,
    ...group.open.ask,
    ...group.open.later,
  ])
  const oldest = Math.max(0, ...openItems.map(item => item.waitingDays))

  const parts = []
  for (const [kind, name] of BAND_NAMES) {
    if (counts[kind] > 0) parts.push(`${name} ${counts[kind]}`)
  }
  const bandVisible = parts.length > 0
  const bandText = bandVisible
    ? `Katheryne  ${parts.join(' · ')}${oldest > 0 ? `  最久等 ${oldest} 天` : ''}`
    : ''

  const newOnes = allItems.filter(item => item.isNew && !item.manual)
  const newText = newOnes.length === 0
    ? ''
    : newOnes.length === 1
      ? `新：${clip(newOnes[0].title, 40)}`
      : `新 ${newOnes.length} 条：${clip(newOnes[0].title, 16)} 等`

  const errors = groups.filter(group => group.error).map(group => group.error)
  const ignored = []
  for (const source of sources) {
    for (const entry of source.ignored ?? []) {
      ignored.push({ ...entry, source: source.key, sourceName: source.name })
    }
  }

  return {
    configured: options.configured !== false,
    guidance: options.guidance,
    groups,
    counts,
    items: allItems,
    band: { visible: bandVisible, text: bandText, warn: oldest >= 3, oldest, newText },
    newItems: newOnes.map(item => item.id),
    newItemUids: newOnes.map(item => item.uid),
    notice: formatNewNotice(newOnes),
    adoptable: groups.flatMap(group => group.open.decide
      .filter(item => item.suggestion !== undefined)
      .map(item => item.id)),
    ignored,
    localMarked: allItems.filter(item => item.syncPending).map(item => item.id),
    firstRun: sources.some(source => source.firstRun === true),
    errors,
    hasError: errors.length > 0,
    now: 0,
  }
}
