import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { FileData, FileItem, FileLink, FileMark, Item, Kind, ProjectInfo, SourceCfg, SourceMode } from '../types'

const PANE = 'katheryne'
// 自动抽取、起草转发用的模型：默认 haiku；/katheryne model <名字> 可换（别名或完整 id，跟 --model 一样解析）
const DEFAULT_MODEL = 'haiku'
async function modelOf($: EngineInterface): Promise<string> {
  const m = await $.store.get('model')
  return typeof m === 'string' && m.trim() ? m.trim() : DEFAULT_MODEL
}
const MIN = 60 * 1000
const DAY = 24 * 60 * MIN

// 跨会话扫描
const SCAN_EVERY = 5 * MIN // 每 5 分钟看一次
const SCAN_WINDOW = 2 * DAY // 只看 2 天内有更新的会话
const LIST_WINDOW = 14 * DAY // 「来源」里列出 14 天内活跃过的项目
const MAX_PER_PASS = 6 // 每轮最多处理几个会话（每个一次模型调用）
const FIRST_LOOK = 1_500_000 // 第一次看某个会话：只读最后 1.5MB
const MAX_READ = 3_000_000 // 单次最多读 3MB（上限 4MiB）
const MIN_GROWTH = 1500 // 新增不到这么多字节就先不看


const items = atom({ plugin: 'katheryne', key: 'items' } as const, [], { shape: 'items-3' })
// 记账文件的解析结果缓存在会话状态里，重载插件后还在。解析规则一变（加字段等）就把 PARSER_VERSION 加一：
// 旧缓存会被当成没有，文件重新解析，不能只看 mtime
export const PARSER_VERSION = 3
const files = atom({ plugin: 'katheryne', key: 'files' } as const, [], { shape: `files-p${PARSER_VERSION}` })
const fileMarks = atom({ plugin: 'katheryne', key: 'fileMarks' } as const, {} as Record<string, FileMark>)
const sources = atom({ plugin: 'katheryne', key: 'sources' } as const, {} as Record<string, SourceCfg>)
const projects = atom({ plugin: 'katheryne', key: 'projects' } as const, [] as ProjectInfo[])
const busy = atom({ plugin: 'katheryne', key: 'busy' } as const, false)
const showClosed = atom({ plugin: 'katheryne', key: 'showClosed' } as const, false)
const showOff = atom({ plugin: 'katheryne', key: 'showOff' } as const, false)
const showSources = atom({ plugin: 'katheryne', key: 'showSources' } as const, false)
const note = atom({ plugin: 'katheryne', key: 'note' } as const, '')
// 被收起的条目（默认都展开）。不用旧键 expanded：它在 0.12/0.13 里记的是「展开的」，会话里的状态在重载插件后还留着，意思正好相反
const collapsedItems = atom({ plugin: 'katheryne', key: 'collapsedItems' } as const, [] as string[])
const fwdOpen = atom({ plugin: 'katheryne', key: 'fwdOpen' } as const, [] as string[])
const crossNote = atom({ plugin: 'katheryne', key: 'crossNote' } as const, '')
const showAdd = atom({ plugin: 'katheryne', key: 'showAdd' } as const, false)
const addKind = atom({ plugin: 'katheryne', key: 'addKind' } as const, 'ask')
const replyFor = atom({ plugin: 'katheryne', key: 'replyFor' } as const, '') // 正在写回复的那一条
const fresh = atom({ plugin: 'katheryne', key: 'fresh' } as const, {} as Record<string, number>) // 新出现的条目：视图键 → 第一次见到的时间

// 你手动加的事：写进你自己的一份记账文件（spec 第 8 节），所有宿主共用
export const ME_KEY = 'katheryne:me'
export const ME_FILE = '.katheryne/me.json'
const ME_NAME = '我加的'
const ME_PREFIX: Record<Kind, string> = { ask: 'Q', decide: 'D', later: 'L' }
const ME_KEEP_DONE = 7 * 24 * 60 * 60 * 1000
const KIND_TITLE: Record<Kind, string> = { ask: '要问 / 回复', decide: '要你定', later: '到时点头' }
const DONE_SHOWN = 5
// 能点的文字的颜色：Button 自己的 color 会被运行时丢掉，所以在 Button 里放一段带主题色的 Text（实测桌面和终端都保留）
const LINK = 'suggestion'
const WRITING_GRACE = 30_000 // 记账文件改动后 30 秒内读坏，当作正在写入
const MODE_LABEL: Record<SourceMode, string> = { off: '关闭', file: '记账文件', extract: '自动抽取' }

type Row = { role: 'user' | 'assistant'; text: string; uuid?: string }

// 后台任务：出错不抛（会话结束或插件重载时，未完成的调用会被拒绝）
function bg(p: Promise<unknown>) {
  p.catch(() => undefined)
}

function basename(p: string) {
  return p.split('/').filter(Boolean).pop() ?? p
}

// 工作树归到它所在的项目
function projectKey(cwd: string) {
  const i = cwd.indexOf('/.claude/worktrees/')
  return i >= 0 ? cwd.slice(0, i) : cwd
}

function cfgOf(all: Record<string, SourceCfg>, key: string): SourceCfg {
  return all[key] ?? { mode: 'off' }
}

function defaultFile(key: string) {
  const slug = basename(key).toLowerCase().replace(/[^a-z0-9一-龥]+/g, '-').replace(/^-|-$/g, '') || 'project'
  return `.katheryne/${slug}.json` // 公共位置，不放在宿主自己的目录里（spec 第 0 节）
}

async function home($: EngineInterface) {
  return (await $.env.get('HOME')) ?? ''
}

function absPath(h: string, p: string) {
  if (p.startsWith('/')) return p
  return `${h}/${p.startsWith('~/') ? p.slice(2) : p}`
}

function eventsPathOf(filePath: string) {
  return filePath.replace(/\.json$/, '') + '-events.jsonl'
}

async function loadSources($: EngineInterface): Promise<Record<string, SourceCfg>> {
  const raw = await $.store.get('sources')
  const stored = typeof raw === 'object' && raw !== null ? (raw as Record<string, SourceCfg>) : {}
  return { ...stored, [ME_KEY]: { mode: 'file', file: ME_FILE } }
}

async function modeFor($: EngineInterface, key: string): Promise<SourceCfg> {
  return cfgOf(await loadSources($), key)
}

async function setSource($: EngineInterface, key: string, mode: SourceMode, file?: string) {
  const all = { ...(await loadSources($)) }
  const prev = cfgOf(all, key)
  all[key] = mode === 'file' ? { mode, file: file ?? prev.file ?? defaultFile(key) } : { mode, file: prev.file }
  await $.store.set('sources', all)
  await update($, sources, () => all)
  if (mode === 'file') await loadFiles($, { force: true })
  await refreshStatus($)
}

// ---------- 存储（跨会话，所有会话共用一份） ----------

// 兼容 0.1.0 存的旧格式（kind: decision/comms，text）
function normalize(raw: unknown): Item | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const o = raw as Record<string, unknown>
  const kind =
    o.kind === 'decision' ? 'decide' : o.kind === 'comms' ? 'ask' : (o.kind as Kind | undefined)
  const title = (o.title ?? o.text) as string | undefined
  if (!kind || !['ask', 'decide', 'later'].includes(kind) || !title) return undefined
  const { text: _old, ...rest } = o
  return { ...(rest as unknown as Item), kind, title }
}

// 自动抽取的事项写在 ~/.katheryne/extract-claude-code.json（spec 第 8 节）：格式同记账文件，
// 别的宿主也能读到；这一份的维护方就是插件自己，动作直接改文件，读不懂时不覆盖
export const EXTRACT_FILE = '.katheryne/extract-claude-code.json'
const EXTRACT_OWNER = 'Claude Code自动抽取'

type ExtractRead = { state: 'ok'; list: Item[]; raw: Record<string, unknown> } | { state: 'missing' } | { state: 'bad' }

function isoOf(ms?: number) {
  return ms ? new Date(ms).toISOString() : undefined
}

function fromExtractItem(raw: unknown): Item | undefined {
  const base = normalize(raw)
  const o = raw as Record<string, unknown>
  if (!base || typeof o.id !== 'string' || !o.id.trim()) return undefined
  const s = (k: string) => (typeof o[k] === 'string' && (o[k] as string).trim() ? (o[k] as string).trim() : undefined)
  const links = Array.isArray(o.links)
    ? o.links
        .map(l => (typeof l === 'string' ? l : typeof l === 'object' && l !== null ? (l as { url?: unknown }).url : undefined))
        .filter((u): u is string => typeof u === 'string' && /^https?:\/\//.test(u))
    : []
  const done = o.status === 'done' || o.status === 'dismissed'
  return {
    id: o.id.trim(),
    kind: base.kind,
    title: base.title,
    who: s('who'),
    expect: s('expect'),
    forward: s('forward'),
    options: s('options'),
    suggestion: s('suggestion'),
    when: s('when'),
    why: s('why'),
    background: s('background'),
    links: links.length ? links : undefined,
    status: !done ? 'open' : o.dismissed === true || o.status === 'dismissed' ? 'dismissed' : 'done',
    closedNote: done ? s('doneNote') : undefined,
    closedAt: done ? timeOf(s('doneAt')) : undefined,
    project: s('project'),
    projectKey: s('projectKey'),
    sessionId: s('sessionId') ?? '',
    sessionLabel: s('sessionLabel') ?? '',
    sourceUuid: s('sourceUuid'),
    createdAt: timeOf(s('since')) ?? 0,
    ...(o.manual === true ? { manual: true as const } : {}),
  }
}

function toExtractItem(i: Item): Record<string, unknown> {
  const closed = i.status !== 'open'
  return {
    id: i.id,
    kind: i.kind,
    title: i.title,
    who: i.who,
    background: i.background,
    expect: i.expect,
    forward: i.forward,
    options: i.options,
    suggestion: i.suggestion,
    when: i.when,
    why: i.why,
    links: i.links,
    status: closed ? 'done' : 'open',
    since: isoOf(i.createdAt),
    doneAt: closed ? isoOf(i.closedAt) : undefined,
    doneNote: closed ? (i.closedNote ?? (i.status === 'dismissed' ? '已忽略' : '已完成')) : undefined,
    dismissed: i.status === 'dismissed' ? true : undefined,
    // 下面几项只给本插件用：哪个项目、哪个会话、哪条消息抽出来的
    project: i.project,
    projectKey: i.projectKey,
    sessionId: i.sessionId || undefined,
    sessionLabel: i.sessionLabel || undefined,
    sourceUuid: i.sourceUuid,
    manual: i.manual,
  }
}

async function readExtract($: EngineInterface): Promise<ExtractRead> {
  let text: string
  try {
    text = await $.fs.read(absPath(await home($), EXTRACT_FILE))
  } catch {
    return { state: 'missing' }
  }
  try {
    const o = JSON.parse(text) as Record<string, unknown>
    const list = Array.isArray(o.items) ? o.items.map(fromExtractItem).filter((i): i is Item => i !== undefined) : []
    return { state: 'ok', list, raw: o }
  } catch {
    return { state: 'bad' }
  }
}

async function loadAll($: EngineInterface): Promise<Item[]> {
  const r = await readExtract($)
  if (r.state === 'ok') return r.list
  if (r.state === 'missing') return []
  return read($, items) // 读不懂（多半正写到一半）：先沿用上次读到的
}

async function saveAll($: EngineInterface, list: Item[]): Promise<boolean> {
  const r = await readExtract($)
  if (r.state === 'bad') {
    $.ui.toast(`~/${EXTRACT_FILE} 现在读不懂，这次没改，免得覆盖掉已有的条目；稍后再试`)
    return false
  }
  const now = await $.clock.now()
  // 办完的留 7 天（同第 7 节）
  const kept = list.filter(i => i.status === 'open' || !i.closedAt || now - i.closedAt < ME_KEEP_DONE)
  const { items: _items, ownerSession: _session, ...head } = r.state === 'ok' ? r.raw : {}
  try {
    const body = { ...head, owner: EXTRACT_OWNER, updatedAt: new Date(now).toISOString(), items: kept.map(toExtractItem) }
    await $.fs.write(absPath(await home($), EXTRACT_FILE), JSON.stringify(body, null, 2) + '\n')
  } catch (err) {
    $.ui.toast(`没写进 ~/${EXTRACT_FILE}，请重试（${String(err).slice(0, 60)}）`)
    return false
  }
  await update($, items, () => kept)
  await refreshStatus($)
  return true
}

// 1.4 以前抽出来的事项存在插件 store 的 items 里：第一次用新版时整份搬进文件，store 里的原样留着
async function migrateExtract($: EngineInterface) {
  if (await $.store.get('extractMigrated')) return
  if ((await readExtract($)).state !== 'missing') {
    await $.store.set('extractMigrated', true)
    return
  }
  const raw = await $.store.get('items')
  const old = Array.isArray(raw) ? raw.map(normalize).filter((i): i is Item => i !== undefined) : []
  if (old.length && !(await saveAll($, old))) return // 没写进去：下次再试
  await $.store.set('extractMigrated', true)
}

// 别的宿主把这一份当记账文件读，点了完成 / 忽略 / 撤销会写进事件文件：由插件读出来改回文件
async function applyExtractEvents($: EngineInterface) {
  let text: string
  try {
    text = await $.fs.read(eventsPathOf(absPath(await home($), EXTRACT_FILE)))
  } catch {
    return
  }
  const lines = text.split('\n').filter(l => l.trim())
  const seenRaw = await $.store.get('extractEventsSeen')
  const seen = typeof seenRaw === 'number' && seenRaw <= lines.length ? seenRaw : 0
  if (seen >= lines.length) return
  const r = await readExtract($)
  if (r.state === 'bad') return // 下次再试
  let list = r.state === 'ok' ? r.list : []
  const now = await $.clock.now()
  let changed = false
  for (const line of lines.slice(seen)) {
    let ev: { id?: unknown; action?: unknown; at?: unknown; note?: unknown }
    try {
      ev = JSON.parse(line) as typeof ev
    } catch {
      continue
    }
    const at = typeof ev.at === 'string' ? (timeOf(ev.at) ?? now) : now
    const note = typeof ev.note === 'string' && ev.note.trim() ? clip(ev.note.trim(), 80) : undefined
    list = list.map(i => {
      if (i.id !== ev.id) return i
      if ((ev.action === 'done' || ev.action === 'dismiss') && i.status === 'open') {
        changed = true
        return { ...i, status: ev.action === 'done' ? 'done' : 'dismissed', closedAt: at, closedNote: note }
      }
      if (ev.action === 'undo' && i.status !== 'open') {
        changed = true
        return { ...i, status: 'open', closedAt: undefined, closedNote: undefined }
      }
      return i
    })
  }
  if (changed && !(await saveAll($, list))) return
  await $.store.set('extractEventsSeen', lines.length)
}

// 抽取事项属于哪个项目 key（老条目只有显示名，按名字对）
function keyOfItem(i: Item, known: ProjectInfo[]): string {
  if (i.projectKey) return i.projectKey
  const byName = known.find(p => p.name === i.project)
  return byName?.key ?? `name:${i.project ?? '其他'}`
}

async function refreshStatus($: EngineInterface) {
  const list = await read($, items)
  const fs = await read($, files)
  const marks = await read($, fileMarks)
  const all = await read($, sources)
  const known = await read($, projects)
  let n = list.filter(i => i.status === 'open' && cfgOf(all, keyOfItem(i, known)).mode === 'extract').length
  for (const f of fs) {
    if (cfgOf(all, f.key).mode !== 'file') continue
    n += f.items.filter(i => i.status === 'open' && !marks[`${f.key}:${i.id}`]).length
  }
  void $.ui.status(n === 0 ? undefined : `待处理 ${n} 项`)
}

async function setStatus($: EngineInterface, id: string, status: Item['status'], note?: string) {
  const list = await loadAll($)
  const now = await $.clock.now()
  await saveAll(
    $,
    list.map(i =>
      i.id === id
        ? { ...i, status, closedAt: status === 'open' ? undefined : now, closedNote: status === 'open' ? undefined : (note ?? i.closedNote) }
        : i,
    ),
  )
}

// ---------- 记账文件：只读数据文件，完成 / 忽略写事件文件 ----------

const KINDS = ['ask', 'decide', 'later']

function toFileItem(raw: unknown): FileItem | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const o = raw as Record<string, unknown>
  const s = (k: string) => (typeof o[k] === 'string' && (o[k] as string).trim() ? (o[k] as string).trim() : undefined)
  const id = s('id')
  const title = s('title')
  const kind = s('kind')
  if (!id || !title || !kind || !KINDS.includes(kind)) return undefined
  const links: { url: string; label?: string }[] = []
  if (Array.isArray(o.links)) {
    for (const l of o.links) {
      if (typeof l === 'string' && /^https?:\/\//.test(l)) links.push({ url: l })
      else if (typeof l === 'object' && l !== null) {
        const url = (l as { url?: unknown }).url
        const label = (l as { label?: unknown }).label
        if (typeof url === 'string' && /^https?:\/\//.test(url)) links.push(typeof label === 'string' ? { url, label } : { url })
      }
    }
  }
  return {
    id,
    kind: kind as Kind,
    title,
    who: s('who'),
    background: s('background'),
    expect: s('expect'),
    forward: s('forward'),
    links: links.length ? links : undefined,
    options: s('options'),
    suggestion: s('suggestion'),
    when: s('when'),
    why: s('why'),
    status: o.status === 'done' ? 'done' : 'open',
    doneAt: s('doneAt'),
    doneNote: s('doneNote'),
    since: timeOf(s('since') ?? s('createdAt')),
  }
}

function timeOf(iso?: string): number | undefined {
  if (!iso) return undefined
  const t = Date.parse(iso)
  return Number.isNaN(t) ? undefined : t
}

// 文件里没写 since 的条目：从 Katheryne 第一次读到它算起（记在 store 的 firstSeen）
async function stampSince($: EngineInterface, key: string, list: FileItem[]): Promise<FileItem[]> {
  const raw = (await $.store.get('firstSeen')) as Record<string, number> | undefined
  const seen: Record<string, number> = { ...(raw ?? {}) }
  const now = await $.clock.now()
  const prefix = `${key}:`
  const live = new Set(list.map(i => prefix + i.id))
  let dirty = false
  for (const k of Object.keys(seen)) {
    if (k.startsWith(prefix) && !live.has(k)) {
      delete seen[k]
      dirty = true
    }
  }
  const out = list.map(i => {
    if (i.since !== undefined) return i
    const k = prefix + i.id
    if (seen[k] === undefined) {
      seen[k] = now
      dirty = true
    }
    return { ...i, since: seen[k] }
  })
  if (dirty) await $.store.set('firstSeen', seen)
  return out
}

// 已经挂了几整天（不到一天返回 0）
export function daysWaiting(since: number | undefined, now: number): number {
  if (since === undefined || since > now) return 0
  return Math.floor((now - since) / DAY)
}

// 文件顶层的外部文档链接：{"doc": {"label", "url"}}，或只写网址
function docOf(o: Record<string, unknown>): FileLink | undefined {
  const ok = (u: unknown): u is string => typeof u === 'string' && /^https?:\/\//.test(u)
  const d = o.doc
  if (ok(d)) return { url: d }
  if (typeof d === 'object' && d !== null) {
    const { url, label } = d as { url?: unknown; label?: unknown }
    if (ok(url)) return typeof label === 'string' && label.trim() ? { url, label: label.trim().slice(0, 30) } : { url }
  }
  return undefined
}

// 上次的解析结果能不能直接用：同一个文件、没改过、而且是这一版解析器解析的
export function canReuse(old: FileData | undefined, path: string, mtimeMs: number): old is FileData {
  return Boolean(old && old.state === 'ok' && old.path === path && old.mtimeMs === mtimeMs && old.parser === PARSER_VERSION)
}

async function loadFiles($: EngineInterface, opts: { force?: boolean } = {}) {
  const h = await home($)
  const all = await loadSources($)
  const keys = new Set(Object.keys(all))
  const prev = await read($, files)
  const next: FileData[] = []
  let changed = false
  for (const key of keys) {
    const cfg = cfgOf(all, key)
    const old = prev.find(f => f.key === key)
    if (cfg.mode !== 'file' || !cfg.file) {
      // 关掉的来源：保留上次读到的内容（默认隐藏）
      if (old) next.push(old)
      continue
    }
    const path = absPath(h, cfg.file)
    const name = key === ME_KEY ? 'me' : basename(key)
    let mtimeMs = 0
    try {
      mtimeMs = (await $.fs.stat(path)).mtimeMs
    } catch {
      // 还没手动加过东西：自己那份记账文件不存在是正常的，当空清单
      if (key === ME_KEY) {
        next.push({ key, project: name, path, state: 'ok', parser: PARSER_VERSION, items: [], mtimeMs: 0 })
        if (old?.items.length || old?.state !== 'ok') changed = true
        continue
      }
      next.push({ key, project: name, path, state: 'missing', items: old?.items ?? [], mtimeMs: 0 })
      if (old?.state !== 'missing' || old.path !== path) changed = true
      continue
    }
    if (!opts.force && canReuse(old, path, mtimeMs)) {
      next.push(old)
      continue
    }
    changed = true
    try {
      const o = JSON.parse(await $.fs.read(path)) as Record<string, unknown>
      const parsed = Array.isArray(o.items) ? o.items.map(toFileItem).filter((i): i is FileItem => i !== undefined) : []
      const list = await stampSince($, key, parsed)
      next.push({
        key,
        project: name,
        path,
        state: 'ok',
        parser: PARSER_VERSION,
        updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : undefined,
        doc: docOf(o),
        owner: typeof o.owner === 'string' && o.owner.trim() ? o.owner.trim().slice(0, 40) : undefined,
        ownerSession: typeof o.ownerSession === 'string' && o.ownerSession.trim() ? o.ownerSession.trim().slice(0, 200) : undefined,
        items: list,
        mtimeMs,
      })
    } catch (err) {
      // 刚改过、读出来是坏的：多半是记账对话正写到一半，先沿用上次的内容，过一会儿再读
      const now = await $.clock.now()
      if (old && old.state === 'ok' && old.path === path && now - mtimeMs < WRITING_GRACE) {
        next.push({ ...old, mtimeMs: -1 })
        continue
      }
      next.push({ key, project: name, path, state: 'bad', error: String(err).slice(0, 120), items: old?.items ?? [], mtimeMs })
    }
  }
  if (!changed && next.length === prev.length) return
  await update($, files, () => next)

  // 文件里已经办完、或已经拿掉的条目，本地标记就不用留了
  const marks = { ...(await read($, fileMarks)) }
  let dropped = false
  for (const mk of Object.keys(marks)) {
    const cut = mk.lastIndexOf(':')
    const key = mk.slice(0, cut)
    const id = mk.slice(cut + 1)
    const f = next.find(x => x.key === key)
    if (!f || f.state !== 'ok') continue
    const it = f.items.find(i => i.id === id)
    if (!it || it.status === 'done') {
      delete marks[mk]
      dropped = true
    }
  }
  if (dropped) {
    await $.store.set('fileMarks', marks)
    await update($, fileMarks, () => marks)
  }
  await refreshStatus($)
}

async function appendEvent($: EngineInterface, path: string, ev: Record<string, unknown>) {
  let prev = ''
  try {
    prev = await $.fs.read(path)
  } catch {
    prev = ''
  }
  if (prev && !prev.endsWith('\n')) prev += '\n'
  await $.fs.write(path, prev + JSON.stringify(ev) + '\n')
}

async function markFileItem($: EngineInterface, key: string, id: string, action: 'done' | 'dismiss' | 'undo', note?: string): Promise<boolean> {
  if (key === ME_KEY) return markMine($, id, action, note)
  const f = (await read($, files)).find(x => x.key === key)
  if (!f) return false
  const now = await $.clock.now()
  try {
    await appendEvent($, eventsPathOf(f.path), { id, action, at: new Date(now).toISOString(), ...(note ? { note } : {}) })
  } catch (err) {
    $.ui.toast(`没写进记账文件，${id} 没有标记，请重试（${String(err).slice(0, 60)}）`)
    return false
  }
  const marks = { ...(await read($, fileMarks)) }
  const mk = `${key}:${id}`
  if (action === 'undo') delete marks[mk]
  else marks[mk] = note ? { action, at: now, note } : { action, at: now }
  await $.store.set('fileMarks', marks)
  await update($, fileMarks, () => marks)
  await refreshStatus($)
  $.ui.toast(action === 'undo' ? `已撤销 ${id}` : `${id} 已标记${action === 'done' ? '完成' : '忽略'}，记账对话下次同步`)
  return true
}

// ---------- 自动抽取（来源类型为「自动抽取」的项目） ----------

const SYSTEM = `你是一个"待办整理员"，替用户维护一份待办清单。你会看到一段用户与 AI 助手的对话片段，以及清单里现有的未完成事项。
只找出需要【用户本人】亲自处理的事项，分三类：
- ask（需要你去问 / 回复的）：用户要去找其他人（同事、运维、后端、运营、上级、外部合作方等）询问、回复、转发、催进度、确认。
- decide（现在就能定）：AI 或他人在等用户拍板、选择、确认，现在就能回答。
- later（到时请你点头）：要等某个时间点或某个前提满足后，用户才需要点头（如"等抽样跑完再定""12-03 之后删除前再确认"）。

不要提取：AI 自己会做的事；已在对话中得到答复/解决的；泛泛建议；纯技术细节。宁缺毋滥。
不要重复已有事项（即使措辞不同，说的是同一件事也算重复）。如果对话显示某个已有事项已处理（用户做了决定、说已经发了/问了、或针对该编号作了回复），放进 resolved，并用一句话写结果。

字段要求（都用中文，简洁、写给用户本人看，用"你"称呼）：
- title：一句话标题，不超过 30 字，像"回小王：方案的三条意见已改完""下周发版要不要延期"。
- background：一两句话说清来龙去脉，不超过 120 字。
- ask 额外填：who（找谁）、expect（要对方回什么）、forward（可直接复制转发给对方的完整文字；对话里如果已有拟好的转发文字就原样照抄，没有就根据对话事实写一段礼貌、可直接发出的消息，带上对话里出现的相关链接）。
- decide 额外填：options（可选项，用" / "分隔）、suggestion（AI 的建议，若对话里有）。
- later 额外填：when（什么时候/什么条件下）、why（为什么要你点头，如"删除不可逆"）。
- links：对话里与该事项相关的文档链接（没有就空数组）。
- msg：来源消息编号（如 "m3"）。

只输出 JSON，不要任何其他文字：
{"items":[{"kind":"ask","title":"","who":"","background":"","expect":"","forward":"","links":[],"msg":"m2"},{"kind":"decide","title":"","background":"","options":"","suggestion":"","links":[],"msg":"m4"},{"kind":"later","title":"","background":"","when":"","why":"","links":[],"msg":"m5"}],"resolved":[{"id":"D-3","note":"你选了按建议处理"}]}
没有任何变化时输出 {"items":[],"resolved":[]}`

type RawItem = {
  kind?: string
  title?: string
  who?: string
  background?: string
  expect?: string
  forward?: string
  options?: string
  suggestion?: string
  when?: string
  why?: string
  links?: unknown
  msg?: string
}
type Extracted = { items?: RawItem[]; resolved?: ({ id?: string; note?: string } | string)[] }

function parseJson(text: string): Extracted | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1)) as Extracted
  } catch {
    return undefined
  }
}

function clip(text: string, max: number) {
  return text.length > max ? text.slice(0, max) + '…' : text
}

function str(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t ? clip(t, max) : undefined
}

function describe(i: Item): string {
  const parts = [`${i.id} ${i.title}`]
  if (i.who) parts.push(`找谁：${i.who}`)
  if (i.when) parts.push(`时间：${i.when}`)
  if (i.background) parts.push(`背景：${clip(i.background, 80)}`)
  return parts.join('；')
}

type IngestResult = { ok: true; added: number; closed: number } | { ok: false; reason: string }

// 把一段对话交给模型整理，合并进清单。优先保留最新的消息。
async function ingest(
  $: EngineInterface,
  src: { sessionId: string; label: string; key: string; rows: Row[] },
): Promise<IngestResult> {
  const byTag = new Map<string, string>()
  let budget = 16000
  const picked: string[] = []
  for (let idx = src.rows.length - 1; idx >= 0; idx--) {
    const m = src.rows[idx] as Row
    const body = clip(m.text.trim(), 3000)
    if (budget - body.length < 0) break
    budget -= body.length
    const tag = `m${idx + 1}`
    if (m.uuid) byTag.set(tag, m.uuid)
    picked.unshift(`[${tag}] ${m.role === 'user' ? '用户' : 'AI'}：${body}`)
  }
  if (picked.length === 0) return { ok: true, added: 0, closed: 0 }

  // 只拿同一项目的未完成事项给模型对照
  const known = await read($, projects)
  const open = (await loadAll($)).filter(i => i.status === 'open' && keyOfItem(i, known) === src.key)
  const openText = open.length === 0 ? '（无）' : open.map(describe).join('\n')

  const reply = await $.model.complete({
    model: await modelOf($),
    system: SYSTEM,
    prompt: `【清单里现有的未完成事项】\n${openText}\n\n【新的对话片段，来自会话「${src.label}」】\n${picked.join('\n\n')}`,
    maxTokens: 4000,
    timeoutMs: 120000,
  })
  if (!reply.isAnswered) return { ok: false, reason: reply.reason }
  const parsed = parseJson(reply.text)
  if (!parsed) return { ok: false, reason: '模型输出不是 JSON' }

  // 重新读一次，避免覆盖这期间写入的内容
  let list = await loadAll($)
  const now = await $.clock.now()
  const resolved = new Map<string, string | undefined>()
  for (const r of parsed.resolved ?? []) {
    if (typeof r === 'string') resolved.set(r.trim(), undefined)
    else if (r.id) resolved.set(String(r.id).trim(), str(r.note, 80))
  }
  let closed = 0
  list = list.map(i => {
    if (i.status !== 'open' || !resolved.has(i.id)) return i
    closed += 1
    return { ...i, status: 'done', closedAt: now, closedNote: resolved.get(i.id) }
  })

  let added = 0
  for (const raw of parsed.items ?? []) {
    const kind = raw.kind === 'ask' || raw.kind === 'decide' || raw.kind === 'later' ? raw.kind : undefined
    const title = str(raw.title, 60)
    if (!kind || !title) continue
    if (list.some(i => i.status === 'open' && i.title === title)) continue
    const links = Array.isArray(raw.links)
      ? raw.links.filter((l): l is string => typeof l === 'string' && /^https?:\/\//.test(l)).slice(0, 5)
      : []
    list.push({
      id: nextMineId(list as unknown as Record<string, unknown>[], kind),
      kind,
      title,
      background: str(raw.background, 300),
      who: kind === 'ask' ? str(raw.who, 40) : undefined,
      expect: kind === 'ask' ? str(raw.expect, 200) : undefined,
      forward: kind === 'ask' ? str(raw.forward, 3000) : undefined,
      options: kind === 'decide' ? str(raw.options, 200) : undefined,
      suggestion: kind === 'decide' ? str(raw.suggestion, 200) : undefined,
      when: kind === 'later' ? str(raw.when, 60) : undefined,
      why: kind === 'later' ? str(raw.why, 120) : undefined,
      links: links.length ? links : undefined,
      status: 'open',
      project: basename(src.key),
      projectKey: src.key,
      sessionId: src.sessionId,
      sessionLabel: src.label,
      sourceUuid: raw.msg ? byTag.get(raw.msg.trim()) : undefined,
      createdAt: now,
    })
    added += 1
  }

  await saveAll($, list)
  return { ok: true, added, closed }
}

function summary(r: { added: number; closed: number }) {
  return r.added + r.closed === 0 ? '' : `新增 ${r.added} 项${r.closed ? `，挪进已办完 ${r.closed} 项` : ''}`
}

// ---------- 当前会话 ----------

let running = false

async function extract($: EngineInterface, opts: { fresh?: boolean } = {}) {
  if (running) return
  const key = projectKey(await $.session.root())
  const cfg = await modeFor($, key)
  if (cfg.mode !== 'extract') {
    if (opts.fresh && cfg.mode === 'off') await update($, note, () => `${basename(key)} 的来源是关闭的，可在「来源」里打开`)
    return
  }
  running = true
  await update($, busy, () => true)
  try {
    const sessionId = await $.session.id()
    const seenKey = `seen:${sessionId}`
    const seen = opts.fresh ? undefined : ((await $.store.get(seenKey)) as string | undefined)

    let got = await $.session.messages(seen === undefined ? { last: 16 } : { after: seen })
    if ('deny' in got) got = await $.session.messages({ last: 16 })
    if ('deny' in got) return

    const rows: Row[] = got
      .filter(m => m.text.trim() !== '' && m.uuid !== undefined)
      .map(m => ({ role: m.role, text: m.text, uuid: m.uuid }))
    const lastUuid = got.at(-1)?.uuid
    if (rows.length === 0) {
      if (lastUuid) await $.store.set(seenKey, lastUuid)
      return
    }

    const labelKey = `label:${sessionId}`
    let label = (await $.store.get(labelKey)) as string | undefined
    if (label === undefined) {
      const first = await $.session.messages({ last: 4096 })
      const firstUser = 'deny' in first ? undefined : first.find(m => m.role === 'user' && m.text.trim())
      label = clip((firstUser?.text ?? '未命名会话').replace(/\s+/g, ' ').trim(), 18)
      await $.store.set(labelKey, label)
    }

    const r = await ingest($, { sessionId, label, key, rows })
    if (!r.ok) {
      await update($, note, () => `整理失败：${r.reason}`)
      return
    }
    if (lastUuid) await $.store.set(seenKey, lastUuid)
    await update($, note, () => summary(r))
  } finally {
    running = false
    await update($, busy, () => false)
  }
}

// ---------- 本机的会话记录：发现项目、跨会话抽取 ----------

const encoder = new TextEncoder()

// 会话记录文件里的一行 → 标题、cwd 或一条消息
function parseLine(line: string): { title?: string; titleIsCustom?: boolean; cwd?: string; row?: Row } {
  let o: Record<string, unknown>
  try {
    o = JSON.parse(line) as Record<string, unknown>
  } catch {
    return {}
  }
  if (o.type === 'custom-title' && typeof o.customTitle === 'string') return { title: o.customTitle, titleIsCustom: true }
  if (o.type === 'ai-title' && typeof o.aiTitle === 'string') return { title: o.aiTitle }
  if (o.type !== 'user' && o.type !== 'assistant') return {}
  const cwd = typeof o.cwd === 'string' ? o.cwd : undefined
  if (o.isSidechain || o.isMeta || o.isCompactSummary) return { cwd }
  const m = o.message as { role?: string; content?: unknown } | undefined
  if (!m) return { cwd }
  let text = ''
  if (typeof m.content === 'string') text = m.content
  else if (Array.isArray(m.content)) {
    text = m.content
      .filter((b): b is { type: string; text: string } => typeof b === 'object' && b !== null && (b as { type?: string }).type === 'text')
      .map(b => b.text)
      .join('\n')
  }
  text = text.trim()
  // 系统注入的内容（命令回显、提醒、通知）不算对话
  if (!text || text.startsWith('<')) return { cwd }
  return { cwd, row: { role: m.role === 'assistant' ? 'assistant' : 'user', text, uuid: typeof o.uuid === 'string' ? o.uuid : undefined } }
}

function fallbackLabel(dir: string, id: string) {
  const seg = dir.split('-').filter(Boolean).pop() ?? ''
  return `${seg || '会话'} · ${id.slice(0, 6)}`
}

// 一个 ~/.claude/projects 子目录对应的 cwd：读最新记录文件开头一段找 "cwd"，记下来
async function cwdOfDir($: EngineInterface, root: string, dir: string, file: string): Promise<string | undefined> {
  const cached = (await $.store.get(`dircwd:${dir}`)) as string | undefined
  if (cached) return cached
  try {
    const head = await $.fs.read(`${root}/${dir}/${file}`, { offset: 0, length: 200_000 })
    const m = /"cwd":"([^"]+)"/.exec(head)
    if (m?.[1]) {
      await $.store.set(`dircwd:${dir}`, m[1])
      return m[1]
    }
  } catch {
    // 读不到就算了
  }
  return undefined
}

type DirInfo = { dir: string; cwd?: string; files: { name: string; size: number; mtimeMs: number }[]; newest: number }

async function listDirs($: EngineInterface): Promise<{ root: string; dirs: DirInfo[] }> {
  const root = `${await home($)}/.claude/projects`
  const dirs: DirInfo[] = []
  for (const d of await $.fs.list(root)) {
    if (d.kind !== 'dir') continue
    let entries
    try {
      entries = await $.fs.list(`${root}/${d.name}`)
    } catch {
      continue
    }
    const fs = entries.filter(f => f.kind === 'file' && f.name.endsWith('.jsonl')).map(f => ({ name: f.name, size: f.size, mtimeMs: f.mtimeMs }))
    if (fs.length === 0) continue
    fs.sort((a, b) => b.mtimeMs - a.mtimeMs)
    dirs.push({ dir: d.name, files: fs, newest: fs[0]?.mtimeMs ?? 0 })
  }
  return { root, dirs }
}

// 列项目：要扫会话目录，比较费事。只在打开「来源」、或有项目开着自动抽取时才扫；
// 平时（opts.light）只列当前项目和已经设置过来源的项目
async function refreshProjects($: EngineInterface, opts: { light?: boolean } = {}) {
  const now = await $.clock.now()
  const all = await loadSources($)
  const scan = !opts.light || Object.keys(all).some(k => cfgOf(all, k).mode === 'extract')
  const { root, dirs } = scan ? await listDirs($) : { root: '', dirs: [] as DirInfo[] }
  const byKey = new Map<string, ProjectInfo>()
  for (const p of await read($, projects)) byKey.set(p.key, p)
  for (const k of Object.keys(all)) if (!byKey.has(k)) byKey.set(k, { key: k, name: basename(k), lastActive: 0 })
  for (const d of dirs) {
    if (d.newest < now - LIST_WINDOW) continue
    const cwd = await cwdOfDir($, root, d.dir, d.files[0]?.name ?? '')
    if (!cwd) continue
    const key = projectKey(cwd)
    const prev = byKey.get(key)
    if (!prev || prev.lastActive < d.newest) byKey.set(key, { key, name: basename(key), lastActive: d.newest })
  }
  const mine = projectKey(await $.session.root())
  if (!byKey.has(mine)) byKey.set(mine, { key: mine, name: basename(mine), lastActive: now })
  const list = [...byKey.values()].sort((a, b) => b.lastActive - a.lastActive)
  await update($, projects, () => list)
}

let crossRunning = false

async function heartbeat($: EngineInterface) {
  const me = await $.session.id()
  const now = await $.clock.now()
  const alive = ((await $.store.get('alive')) as Record<string, number> | undefined) ?? {}
  const fresh: Record<string, number> = {}
  for (const [k, v] of Object.entries(alive)) if (v > now - 10 * MIN) fresh[k] = v
  fresh[me] = now
  await $.store.set('alive', fresh)
}

async function crossScan($: EngineInterface) {
  if (crossRunning) return
  crossRunning = true
  try {
    const me = await $.session.id()
    const now = await $.clock.now()
    const all = await loadSources($)
    if (!Object.keys(all).some(k => cfgOf(all, k).mode === 'extract')) {
      await update($, crossNote, () => '')
      return // 没有任何项目开着自动抽取
    }

    // 多个会话都装了这个插件时，同一时间只让一个去扫
    const lock = (await $.store.get('scanLock')) as { owner: string; until: number } | undefined
    if (lock && lock.owner !== me && lock.until > now) return
    await $.store.set('scanLock', { owner: me, until: now + 10 * MIN })

    const { root, dirs } = await listDirs($)
    // 自己也在跑这个插件的会话会自己整理，不重复扫
    const alive = ((await $.store.get('alive')) as Record<string, number> | undefined) ?? {}

    type Cand = { dir: string; id: string; key: string; path: string; size: number; mtimeMs: number }
    const cands: Cand[] = []
    for (const d of dirs) {
      if (d.newest < now - SCAN_WINDOW) continue
      const cwd = await cwdOfDir($, root, d.dir, d.files[0]?.name ?? '')
      if (!cwd) continue
      const key = projectKey(cwd)
      if (cfgOf(all, key).mode !== 'extract') continue // 只扫开着自动抽取的项目
      for (const f of d.files) {
        if (f.mtimeMs < now - SCAN_WINDOW) continue
        const id = f.name.slice(0, -'.jsonl'.length)
        if (id === me || (alive[id] ?? 0) > now - 3 * MIN) continue
        cands.push({ dir: d.dir, id, key, path: `${root}/${d.dir}/${f.name}`, size: f.size, mtimeMs: f.mtimeMs })
      }
    }
    cands.sort((a, b) => b.mtimeMs - a.mtimeMs)

    const offsets = ((await $.store.get('offsets')) as Record<string, number> | undefined) ?? {}
    let touched = 0
    let added = 0
    let closed = 0
    let failed = 0
    for (const c of cands) {
      if (touched >= MAX_PER_PASS) break
      const prev = offsets[c.id]
      let start: number
      if (prev === undefined || c.size < prev) start = Math.max(0, c.size - FIRST_LOOK)
      else if (c.size - prev < MIN_GROWTH) continue
      else start = prev
      if (c.size - start > MAX_READ) start = c.size - MAX_READ
      const atLineStart = start === 0 || start === prev

      let text: string
      try {
        text = await $.fs.read(c.path, { offset: start, length: c.size - start })
      } catch {
        continue
      }
      const lastNl = text.lastIndexOf('\n')
      if (lastNl < 0) continue
      const tail = text.slice(lastNl + 1)
      const nextOffset = c.size - encoder.encode(tail).length
      const lines = text.slice(0, lastNl).split('\n')
      if (!atLineStart) lines.shift() // 从文件中间开始读，第一行不完整

      const labelKey = `label:${c.id}`
      let label = (await $.store.get(labelKey)) as string | undefined
      const isCustom = (await $.store.get(`labelCustom:${c.id}`)) === true
      let newTitle: string | undefined
      let newIsCustom = false
      const rows: Row[] = []
      for (const line of lines) {
        const p = parseLine(line)
        if (p.title && (p.titleIsCustom || (!isCustom && !newIsCustom))) {
          newTitle = p.title
          newIsCustom = newIsCustom || Boolean(p.titleIsCustom)
        }
        if (p.row) rows.push(p.row)
      }
      if (newTitle) {
        label = clip(newTitle, 24)
        await $.store.set(labelKey, label)
        if (newIsCustom) await $.store.set(`labelCustom:${c.id}`, true)
      }
      label = label ?? fallbackLabel(c.dir, c.id)

      const textLen = rows.reduce((n, r) => n + r.text.length, 0)
      if (textLen >= 100) {
        touched += 1
        await update($, crossNote, () => `正在整理「${label}」…`)
        const r = await ingest($, { sessionId: c.id, label: label as string, key: c.key, rows })
        if (!r.ok) {
          failed += 1
          continue // 不前移读到的位置，下轮再试
        }
        added += r.added
        closed += r.closed
      }
      offsets[c.id] = nextOffset
      await $.store.set('offsets', offsets)
    }

    const at = await $.clock.now()
    const parts = [`自动抽取：${fmtTime(at).slice(6)} 看过 ${touched} 个有更新的会话`]
    const s = summary({ added, closed })
    if (s) parts.push(s)
    if (failed) parts.push(`${failed} 个失败，下轮重试`)
    await update($, crossNote, () => parts.join('，'))
  } catch (err) {
    await update($, crossNote, () => `扫描其他会话失败：${String(err).slice(0, 80)}`)
  } finally {
    await $.store.delete('scanLock')
    crossRunning = false
  }
}

// ---------- 一次性迁移 ----------

// ---------- 手动添加 ----------

const KIND_WORDS: Record<string, Kind> = { 问: 'ask', 回: 'ask', ask: 'ask', 定: 'decide', decide: 'decide', 等: 'later', later: 'later' }

// 「问 找张三确认合同」→ ask；不写类型默认「问」
function parseAdd(text: string): { kind: Kind; title: string } | undefined {
  const t = text.trim()
  if (!t) return undefined
  const m = /^(\S+)\s+([\s\S]+)$/.exec(t)
  const k = m ? KIND_WORDS[m[1] as string] : undefined
  return k && m ? { kind: k, title: (m[2] as string).trim() } : { kind: 'ask', title: t }
}

// 自己那份记账文件：Katheryne 代你维护，直接改文件（不走事件文件）；办完的留 7 天
type MineFile = { updatedAt?: string; owner?: string; items: Record<string, unknown>[] }

export function nextMineId(items: Record<string, unknown>[], kind: Kind): string {
  const p = ME_PREFIX[kind]
  const n = Math.max(0, ...items.map(i => /^([A-Z])-(\d+)$/.exec(String(i.id ?? ''))).filter(m => m && m[1] === p).map(m => Number((m as RegExpExecArray)[2])))
  return `${p}-${n + 1}`
}

async function writeMine($: EngineInterface, change: (items: Record<string, unknown>[], now: number) => Record<string, unknown>[]): Promise<boolean> {
  const path = absPath(await home($), ME_FILE)
  let cur: MineFile = { items: [] }
  let text: string | undefined
  try {
    text = await $.fs.read(path)
  } catch {
    text = undefined // 文件不存在：当空清单
  }
  if (text !== undefined) {
    // 文件在但读不懂（比如另一个工具正写到一半）：不覆盖，免得把已有条目清掉
    let o: Partial<MineFile>
    try {
      o = JSON.parse(text) as Partial<MineFile>
    } catch {
      $.ui.toast(`~/${ME_FILE} 现在读不懂，这次没改，免得覆盖掉已有的条目；稍后再试`)
      return false
    }
    cur = { ...o, items: Array.isArray(o.items) ? o.items : [] }
  }
  const now = await $.clock.now()
  const items = change(cur.items, now).filter(i => {
    if (i.status !== 'done') return true
    const t = Date.parse(String(i.doneAt ?? ''))
    return Number.isNaN(t) || now - t < ME_KEEP_DONE
  })
  try {
    await $.fs.write(path, JSON.stringify({ ...cur, owner: '我自己', updatedAt: new Date(now).toISOString(), items }, null, 2) + '\n')
  } catch (err) {
    $.ui.toast(`没写进 ~/${ME_FILE}，请重试（${String(err).slice(0, 60)}）`)
    return false
  }
  await loadFiles($, { force: true })
  return true
}

async function markMine($: EngineInterface, id: string, action: 'done' | 'dismiss' | 'undo', note?: string): Promise<boolean> {
  const ok = await writeMine($, (items, now) =>
    items.map(i => {
      if (i.id !== id) return i
      if (action === 'undo') {
        const { doneAt: _a, doneNote: _b, ...rest } = i
        return { ...rest, status: 'open' }
      }
      return { ...i, status: 'done', doneAt: new Date(now).toISOString(), doneNote: note ?? (action === 'done' ? '已完成' : '已忽略') }
    }),
  )
  if (ok) $.ui.toast(action === 'undo' ? `已撤销 ${id}` : `${id} 已${action === 'done' ? '完成' : '忽略'}`)
  return ok
}

async function addManual($: EngineInterface, kind: Kind, title: string) {
  const t = clip(title.replace(/\s+/g, ' '), 80)
  let id = ''
  const ok = await writeMine($, (items, now) => {
    id = nextMineId(items, kind)
    return [...items, { id, kind, title: t, since: new Date(now).toISOString(), status: 'open' }]
  })
  if (ok) $.ui.toast(`已添加 ${id} 到「${ME_NAME}」：${t}`)
  return ok ? { id, title: t } : undefined
}

// ---------- 改名前的数据：一次性从旧插件 ai-inbox 的 store 拷过来 ----------

const OLD_STORE = /^ai-inbox_local-mods-[0-9a-f]+\.json$/
const SKIP_KEYS = new Set(['alive', 'scanLock']) // 临时状态，不搬

async function importOldStore($: EngineInterface) {
  if (await $.store.get('importedFrom')) return
  const dir = `${await home($)}/.claude/plugins/store`
  let entries: { name: string; mtimeMs: number }[] = []
  try {
    entries = (await $.fs.list(dir)).filter(f => OLD_STORE.test(f.name))
  } catch {
    entries = []
  }
  const now = await $.clock.now()
  const old = entries.sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
  if (!old) {
    await $.store.set('importedFrom', { file: null, at: now, keys: 0 })
    return
  }
  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(await $.fs.read(`${dir}/${old.name}`)) as Record<string, unknown>
  } catch (err) {
    $.ui.toast(`Katheryne：旧数据读不了，下次启动再试（${String(err).slice(0, 60)}）`)
    return // 不写标记，下次再试
  }
  let n = 0
  for (const [k, v] of Object.entries(data)) {
    if (SKIP_KEYS.has(k)) continue
    if ((await $.store.get(k)) !== undefined) continue // 新插件已经有的不覆盖
    await $.store.set(k, v)
    n++
  }
  // 旧版没存过来源（靠代码里的预设显示记账文件）：按旧版的约定把来源写进来。
  // 旧版的约定：项目 <名字> 的记账文件在 ~/.claude/kk-todo/<名字>.json
  const legacy: Record<string, SourceCfg> = {}
  if (data.sources === undefined && (await $.store.get('sources')) === undefined) {
    let ledgers: string[] = []
    try {
      ledgers = (await $.fs.list(`${await home($)}/.claude/kk-todo`)).map(f => f.name).filter(x => /^[^/]+\.json$/.test(x))
    } catch {
      ledgers = []
    }
    const cwds = Object.entries(data)
      .filter(([k, v]) => k.startsWith('dircwd:') && typeof v === 'string')
      .map(([, v]) => projectKey(v as string))
    for (const file of ledgers) {
      const slug = file.slice(0, -5)
      const key = cwds.find(c => basename(c).toLowerCase() === slug.toLowerCase())
      if (key && !legacy[key]) legacy[key] = { mode: 'file', file: `.claude/kk-todo/${file}` }
    }
    if (Object.keys(legacy).length) await $.store.set('sources', legacy)
  }
  // 旧文件原样留着，不删。几个会话同时启动时可能都在导入：先写完的那个留下记录
  if (!(await $.store.get('importedFrom'))) await $.store.set('importedFrom', { file: old.name, at: now, keys: n, legacySources: legacy })
}

// ---------- 起草转发文字（给没有转发文字的「要问 / 回复」事项） ----------

const drafting = new Set<string>()

async function draftForward($: EngineInterface, id: string) {
  if (drafting.has(id)) return
  const item = (await loadAll($)).find(i => i.id === id)
  if (!item) return
  drafting.add(id)
  await update($, note, () => `正在起草 ${id} 的转发文字…`)
  try {
    const facts = [
      `事项：${item.title}`,
      item.who ? `对象：${item.who}` : '',
      item.background ? `背景：${item.background}` : '',
      item.expect ? `希望对方回：${item.expect}` : '',
      (item.links ?? []).length ? `相关链接：${(item.links ?? []).join(' ')}` : '',
    ]
      .filter(Boolean)
      .join('\n')
    const reply = await $.model.complete({
      model: await modelOf($),
      system:
        '你替用户起草一段发给同事的工作消息（工作聊天私聊）。要求：中文，礼貌、简洁、直接说事，写清楚需要对方做什么、回什么；只用给出的事实，不要编造数字、时间或结论；不确定的地方用「（待补充：…）」标出来；有链接就带上。只输出消息正文，不要任何解释。',
      prompt: facts,
      maxTokens: 800,
      timeoutMs: 60000,
    })
    if (!reply.isAnswered || !reply.text.trim()) {
      await update($, note, () => `起草失败：${reply.isAnswered ? 'empty-reply' : reply.reason}`)
      return
    }
    const text = clip(reply.text.trim(), 3000)
    const list = await loadAll($)
    await saveAll($, list.map(i => (i.id === id ? { ...i, forward: text } : i)))
    await update($, note, () => `${id} 的转发文字已起草，发出前请核对`)
  } finally {
    drafting.delete(id)
  }
}

// ---------- 注册 ----------

// 按显示宽度截断，末尾加「…」
function clipCols(text: string, max: number) {
  if (cols(text) <= max) return text
  let out = ''
  for (const c of text) {
    if (cols(out + c) > max - 1) break
    out += c
  }
  return `${out}…`
}

// 显示宽度：中日韩全角字符算两格
function cols(text: string) {
  let n = 0
  for (const c of text) n += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(c) ? 2 : 1
  return n
}

function fmtTime(ms: number) {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`
}

// 卡片用的统一视图：记账文件事项和抽取事项都转成它
type View = {
  key: string // 渲染用的唯一键
  id: string
  kind: Kind
  title: string
  who?: string
  when?: string
  background?: string
  expect?: string
  options?: string
  suggestion?: string
  why?: string
  forward?: string
  links: { label: string; url: string }[]
  isOpen: boolean
  closedText?: string
  closedAt: number
  since?: number // 开始挂着的时间：用来算「已等 N 天」
  origin: { type: 'file'; key: string; mark?: FileMark } | { type: 'chat'; item: Item }
}

// 把记账文件事项和抽取事项组装成视图，按项目分组；面板和输入框上方横条共用
export function assemble(a: {
  fileList: FileData[]
  list: Item[]
  marks: Record<string, FileMark>
  all: Record<string, SourceCfg>
  known: ProjectInfo[]
  withOff: boolean
}) {
  const { fileList, list, marks, all, known, withOff } = a
  const isOn = (key: string) => cfgOf(all, key).mode !== 'off'
  // ---- 组装视图，按项目分组 ----
  const groups = new Map<string, View[]>()
  const push = (key: string, v: View) => {
    const g = groups.get(key) ?? []
    g.push(v)
    groups.set(key, g)
  }
  for (const f of fileList) {
    if (cfgOf(all, f.key).mode === 'file') groups.set(f.key, groups.get(f.key) ?? [])
    for (const it of f.items) {
      const mark = marks[`${f.key}:${it.id}`]
      const doneAt = it.doneAt ? Date.parse(it.doneAt) : NaN
      push(f.key, {
        key: `f-${f.project}-${it.id}`,
        id: it.id,
        kind: it.kind,
        title: it.title,
        who: it.who,
        when: it.when,
        background: it.background,
        expect: it.expect,
        options: it.options,
        suggestion: it.suggestion,
        why: it.why,
        forward: it.forward,
        links: (it.links ?? []).map(l => ({ url: l.url, label: l.label ?? linkLabel(l.url) })),
        isOpen: it.status === 'open' && !mark,
        closedText:
          it.status === 'done'
            ? it.doneNote
            : mark
              ? `${mark.note ?? `已标记${mark.action === 'done' ? '完成' : '忽略'}`}，等记账对话同步`
              : undefined,
        closedAt: it.status === 'done' ? (Number.isNaN(doneAt) ? 0 : doneAt) : (mark?.at ?? 0),
        since: it.since,
        origin: { type: 'file', key: f.key, mark },
      })
    }
  }
  for (const i of list) {
    push(keyOfItem(i, known), {
      key: `c-${i.id}`,
      id: i.id,
      kind: i.kind,
      title: i.title,
      who: i.who,
      when: i.when,
      background: i.background,
      expect: i.expect,
      options: i.options,
      suggestion: i.suggestion,
      why: i.why,
      forward: i.forward,
      links: (i.links ?? []).map(url => ({ url, label: linkLabel(url) })),
      isOpen: i.status === 'open',
      closedText: i.status === 'done' ? (i.closedNote ?? '已办完') : i.status === 'dismissed' ? '已忽略' : undefined,
      closedAt: i.closedAt ?? 0,
      since: i.createdAt,
      origin: { type: 'chat', item: i },
    })
  }
  const latest = (vs: View[]) => Math.max(0, ...vs.map(v => (v.origin.type === 'chat' ? v.origin.item.createdAt : 0)))
  // 自己那份（手动加的）：没有条目就不占一组
  if ((groups.get(ME_KEY) ?? []).length === 0) groups.delete(ME_KEY)
  const allKeys = [...groups.keys()]
  // 关掉的来源：抽出来的条目默认隐藏
  const isManual = (v: View) => v.origin.type === 'file' && v.origin.key === ME_KEY
  const hiddenCount = allKeys.filter(k => !isOn(k)).reduce((n, k) => n + (groups.get(k) ?? []).filter(v => v.isOpen && !isManual(v)).length, 0)
  if (!withOff) for (const k of allKeys) if (!isOn(k)) groups.set(k, (groups.get(k) ?? []).filter(isManual))
  const visibleKeys = allKeys.filter(k => withOff || isOn(k) || (groups.get(k) ?? []).length > 0)
  const mode = (k: string) => cfgOf(all, k).mode
  const order = visibleKeys.sort((a, b) => {
    if ((mode(a) === 'file') !== (mode(b) === 'file')) return mode(a) === 'file' ? -1 : 1
    if (isOn(a) !== isOn(b)) return isOn(a) ? -1 : 1
    return latest(groups.get(b) ?? []) - latest(groups.get(a) ?? [])
  })
  const visibleOpen = order.flatMap(k => (groups.get(k) ?? []).filter(v => v.isOpen && (isOn(k) || isManual(v))))
  return { groups, order, visibleOpen, hiddenCount, isOn, isManual }
}

const FRESH_FOR = DAY // 「新」标记最多留一天

// 比对「见过的条目」：seen 为空表示第一次运行，只记下不提醒
export function diffNew(seen: string[] | undefined, allKeys: string[], openKeys: string[]) {
  if (seen === undefined) return { newKeys: [] as string[], seen: allKeys }
  const known = new Set(seen)
  return { newKeys: openKeys.filter(k => !known.has(k)), seen: allKeys }
}

// 「新」标记：过期或已经不在待处理里的拿掉
export function pruneFresh(map: Record<string, number>, openKeys: string[], now: number) {
  const open = new Set(openKeys)
  const out: Record<string, number> = {}
  for (const [k, t] of Object.entries(map)) if (open.has(k) && now - t < FRESH_FOR) out[k] = t
  return out
}

const KIND_NAME: Record<Kind, string> = { ask: '要问', decide: '要定', later: '到时' }

// 每次同步后：发现新的待处理条目就弹提示、记上「新」标记（kk 自己手动加的不算）
async function noticeNew($: EngineInterface) {
  const args = {
    fileList: await read($, files),
    list: await read($, items),
    marks: await read($, fileMarks),
    all: await read($, sources),
    known: await read($, projects),
  }
  const everything = assemble({ ...args, withOff: true })
  const allKeys = [...everything.groups.values()].flat().map(v => v.key)
  const open = assemble({ ...args, withOff: false }).visibleOpen.filter(v => !(v.origin.type === 'file' && v.origin.key === ME_KEY))
  const raw = (await $.store.get('seenKeys')) as string[] | undefined
  const { newKeys, seen } = diffNew(raw, allKeys, open.map(v => v.key))
  const now = await $.clock.now()
  if (JSON.stringify(seen) !== JSON.stringify(raw)) await $.store.set('seenKeys', seen)
  const old = ((await $.store.get('fresh')) as Record<string, number> | undefined) ?? {}
  const map = pruneFresh(old, open.map(v => v.key), now)
  for (const k of newKeys) map[k] = now
  if (JSON.stringify(map) !== JSON.stringify(old)) await $.store.set('fresh', map)
  if (JSON.stringify(map) !== JSON.stringify(await read($, fresh))) await update($, fresh, () => map)
  if (newKeys.length === 0) return
  const added = open.filter(v => newKeys.includes(v.key))
  const first = added[0]
  if (!first) return
  const src = first.origin
  const who = src.type === 'file' ? (args.fileList.find(f => f.key === src.key)?.owner ?? '') : ''
  $.ui.toast(
    added.length === 1
      ? `Katheryne 新事项（${KIND_NAME[first.kind]}）：${clip(first.title, 40)}${who ? `　来自${who}` : ''}`
      : `Katheryne 新增 ${added.length} 条：${added.slice(0, 3).map(v => clip(v.title, 16)).join('、')}${added.length > 3 ? '…' : ''}`,
  )
}

// 看过了：拿掉「新」标记（不给 keys = 全部）
async function ackFresh($: EngineInterface, keys?: string[]) {
  const old = ((await $.store.get('fresh')) as Record<string, number> | undefined) ?? {}
  const map = keys ? Object.fromEntries(Object.entries(old).filter(([k]) => !keys.includes(k))) : {}
  if (Object.keys(map).length === Object.keys(old).length) return
  await $.store.set('fresh', map)
  await update($, fresh, () => map)
}

function linkLabel(url: string) {
  try {
    return new URL(url).host
  } catch {
    return '链接'
  }
}

type Tone = 'link' | 'success' | 'quiet'

// 状态点：绿=通过，黄=留意，红=紧急，灰=关闭（三色只用在这里；用主题色，深浅主题都清楚）
const DOT_COLOR = { green: 'success', yellow: 'warning', red: 'error', gray: 'inactive' } as const

async function runModel($: EngineInterface, name: string) {
  if (!name) return { text: `现在用的模型：${await modelOf($)}。换模型：/katheryne model <名字>（如 haiku、sonnet，或完整的模型 id）；/katheryne model default 恢复默认（${DEFAULT_MODEL}）。` }
  if (name === 'default') {
    await $.store.delete('model')
    return { text: `已恢复默认模型：${DEFAULT_MODEL}` }
  }
  await $.store.set('model', name)
  return { text: `已改用模型：${name}。自动抽取和起草转发都用它。` }
}

async function runAdd($: EngineInterface, args: string) {
  const p = parseAdd(args)
  if (!p) return { text: '用法：/katheryne add [问|定|等] 标题。例：/katheryne add 定 下周发版要不要延期' }
  const it = await addManual($, p.kind, p.title)
  if (!it) return { text: `没加上：写不进 ~/${ME_FILE}，请重试。` }
  return { text: `已添加 ${it.id}（${KIND_TITLE[p.kind]}）到「${ME_NAME}」：${it.title}` }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await importOldStore($).catch(() => undefined)
    await $.command.register({ name: 'katheryne', description: '打开 Katheryne 待处理面板' })
    await $.command.register({ name: 'katheryne-add', description: '手动加一条：/katheryne-add [问|定|等] 标题（不写类型算「问」）' })
    await $.command.register({ name: 'inbox', description: '打开 Katheryne 待处理面板（/katheryne 的别名）' })
    await $.command.register({
      name: 'katheryne-scan',
      description: '立即刷新：重读记账文件，整理开着自动抽取的项目',
    })
    await $.command.register({
      name: 'katheryne-source',
      description: '设置来源：/katheryne-source <项目名> off|file|extract [记账文件路径]；不带参数列出当前设置',
    })

    await migrateExtract($)
    await applyExtractEvents($)
    const list = await loadAll($)
    await update($, items, () => list)
    const marks = ((await $.store.get('fileMarks')) as Record<string, FileMark> | undefined) ?? {}
    await update($, fileMarks, () => marks)
    const freshSaved = ((await $.store.get('fresh')) as Record<string, number> | undefined) ?? {}
    await update($, fresh, () => freshSaved)
    const all = await loadSources($)
    await update($, sources, () => all)
    // 会话状态在重载插件后还在：只表示「正在进行」的临时状态一律清掉，免得卡在「正在整理…」或开着上一版的回复框
    await update($, busy, () => false)
    await update($, note, () => '')
    await update($, crossNote, () => '')
    await update($, replyFor, () => '')
    void $.ui.open({ id: PANE, title: 'Katheryne' })

    bg(
      (async () => {
        await refreshProjects($, { light: true })
        await loadFiles($)
        await noticeNew($)
      })(),
    )

    // 其它会话也可能写入：定时同步；同时报一声“我在”
    $.clock.every(15000, () => {
      bg(
        (async () => {
          await applyExtractEvents($)
          const fresh = await loadAll($)
          if (JSON.stringify(fresh) !== JSON.stringify(await read($, items))) await update($, items, () => fresh)
          const m = ((await $.store.get('fileMarks')) as Record<string, FileMark> | undefined) ?? {}
          if (JSON.stringify(m) !== JSON.stringify(await read($, fileMarks))) await update($, fileMarks, () => m)
          const s = await loadSources($)
          if (JSON.stringify(s) !== JSON.stringify(await read($, sources))) await update($, sources, () => s)
          await loadFiles($)
          await noticeNew($)
          await refreshStatus($)
        })(),
      )
    })
    bg(heartbeat($))
    $.clock.every(MIN, () => bg(heartbeat($)))

    // 跨会话抽取（只对开着自动抽取的项目）：启动 20 秒后先扫一轮，之后每 5 分钟；顺带刷新项目列表
    $.clock.after(20000, () => bg(crossScan($)))
    $.clock.every(SCAN_EVERY, () => {
      bg(refreshProjects($, { light: true }))
      bg(crossScan($))
    })

    return next(e)
  })

  for (const command of ['katheryne', 'inbox']) {
    on('command.run', { command }, async ($, e) => {
      // /katheryne add … 也能加一条
      const args = String((e as { args?: unknown }).args ?? '').trim()
      if (/^add(\s|$)/.test(args)) return runAdd($, args.slice(3))
      if (/^model(\s|$)/.test(args)) return runModel($, args.slice(5).trim())
      await $.ui.open({ id: PANE, title: 'Katheryne' })
      return { text: '已打开 Katheryne 面板。' }
    })
  }
  on('command.run', { command: 'katheryne-add' }, async ($, e) => runAdd($, String((e as { args?: unknown }).args ?? '')))

  on('command.run', { command: 'katheryne-scan' }, async $ => {
    $.clock.after(0, () => {
      bg(loadFiles($, { force: true }))
      bg(extract($, { fresh: true }))
      bg(crossScan($))
    })
    return { text: '正在刷新…' }
  })

  on('command.run', { command: 'katheryne-source' }, async ($, e) => {
    await refreshProjects($)
    const known = await read($, projects)
    const all = await loadSources($)
    const args = (e.args ?? '').trim().split(/\s+/).filter(Boolean)
    if (args.length === 0) {
      const lines = known.map(p => {
        const c = cfgOf(all, p.key)
        return `${p.name}：${MODE_LABEL[c.mode]}${c.mode === 'file' && c.file ? `（${c.file}）` : ''}`
      })
      return { text: `来源设置：\n${lines.join('\n')}\n\n用法：/katheryne-source <项目名> off|file|extract [记账文件路径]` }
    }
    const [name, modeArg, file] = args
    const mode = modeArg === 'off' || modeArg === 'file' || modeArg === 'extract' ? modeArg : undefined
    const p = known.find(x => x.name === name || x.key === name)
    if (!p || !mode) return { text: `没认出来。用法：/katheryne-source <项目名> off|file|extract [记账文件路径]\n项目：${known.map(x => x.name).join('、')}` }
    await setSource($, p.key, mode, file)
    const c = cfgOf(await loadSources($), p.key)
    return { text: `${p.name} 的来源已设为「${MODE_LABEL[mode]}」${mode === 'file' ? `：${c.file}` : ''}` }
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && !e.isAborted) {
      $.clock.after(0, () => bg(extract($)))
    }
    return next(e)
  })

  // 输入框正上方的一行：面板关着也看得到在等你的事；有新事项时带上标题
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // 每个挂了横条的插件各问一次，e.plugin 是被问的那个；测试挂载时不带它
    const asked = (e as { plugin?: string }).plugin
    if ((asked !== undefined && asked !== 'katheryne') || e.props.hasSurvey) return next(e)
    const args = {
      fileList: await read($, files),
      list: await read($, items),
      marks: await read($, fileMarks),
      all: await read($, sources),
      known: await read($, projects),
    }
    const { visibleOpen } = assemble({ ...args, withOff: false })
    const freshMap = await read($, fresh)
    const now = await $.clock.now()
    const newOnes = visibleOpen.filter(v => freshMap[v.key] !== undefined && now - (freshMap[v.key] as number) < FRESH_FOR)
    if (visibleOpen.length === 0) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const n = (k: Kind) => visibleOpen.filter(v => v.kind === k).length
    const parts = [n('decide') && `要你定 ${n('decide')}`, n('ask') && `要问 ${n('ask')}`, n('later') && `到时 ${n('later')}`].filter(Boolean).join(' · ')
    const oldest = Math.max(0, ...visibleOpen.map(v => daysWaiting(v.since, now)))
    const width = Math.max(24, e.props.bodyColumns)
    const head = `Katheryne  ${parts}`
    const waitText = oldest > 0 ? `最久等 ${oldest} 天` : ''
    const newText = newOnes.length === 0 ? '' : newOnes.length === 1 ? `新：${(newOnes[0] as View).title}` : `新 ${newOnes.length} 条：${(newOnes[0] as View).title} 等`
    const room = width - cols(head) - cols(waitText) - 16
    // 面板已经开着时，再 open 只会改标题、不会调到前面（被别的标签盖住或侧栏收起时就像没反应）：先关再开
    const open = async () => {
      if ((await $.ui.panes()).some(p => p.id === PANE)) await $.ui.close({ id: PANE })
      await $.ui.open({ id: PANE, title: 'Katheryne', focus: true })
    }
    return (
      <Box flexDirection="row" columnGap={2}>
        <Text dimColor>{head}</Text>
        {waitText && (
          <Text color={oldest >= 3 ? 'warning' : undefined} dimColor={oldest < 3}>
            {waitText}
          </Text>
        )}
        {newText && room > 6 && <Text color="success">{clipCols(newText, room)}</Text>}
        <Box flexDirection="row" columnGap={1}>
          <Text color={LINK}>›</Text>
          <Button key="band-open" label="打开" onPress={open} />
          {newOnes.length > 0 && <Button key="band-ack" label="知道了" onPress={() => ackFresh($)} />}
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Link, Markdown, Select, Input } = $.ui.resolve(e)
    const list = await read($, items)
    const fileList = await read($, files)
    const marks = await read($, fileMarks)
    const all = await read($, sources)
    const known = await read($, projects)
    const isBusy = await read($, busy)
    const withClosed = await read($, showClosed)
    const withOff = await read($, showOff)
    const withSources = await read($, showSources)
    const msg = await read($, note)
    const collapsedIds = await read($, collapsedItems)
    const fwdIds = await read($, fwdOpen)
    const cross = await read($, crossNote)
    const isAdding = await read($, showAdd)
    const kindToAdd = await read($, addKind)
    const replyingTo = await read($, replyFor)
    const freshMap = await read($, fresh)
    const sessionId = await $.session.id()
    const root = await $.session.root()
    const now = await $.clock.now()

    const dot = (color: keyof typeof DOT_COLOR, _alt: string) => (
      <Text color={DOT_COLOR[color]}>
        ●
      </Text>
    )
    const nameOf = (key: string) => (key === ME_KEY ? ME_NAME : known.find(p => p.key === key)?.name ?? (key.startsWith('name:') ? key.slice(5) : basename(key)))

    const { groups, order, visibleOpen, hiddenCount, isOn, isManual } = assemble({ fileList, list, marks, all, known, withOff })
    const count = (vs: View[], k: Kind) => vs.filter(v => v.kind === k).length

    if (e.props.placement === 'widget') {
      return (
        <Box flexDirection="column">
          <Text bold>待处理 {visibleOpen.length}</Text>
          <Text dimColor>
            要问 {count(visibleOpen, 'ask')} · 要定 {count(visibleOpen, 'decide')} · 到时 {count(visibleOpen, 'later')}
          </Text>
        </Box>
      )
    }

    const flip = (ids: string[], key: string) => (ids.includes(key) ? ids.filter(x => x !== key) : [...ids, key])
    const toggleDetail = async (key: string) => {
      await ackFresh($, [key])
      await update($, collapsedItems, ids => flip(ids, key))
    }
    const toggleFwd = (key: string) => update($, fwdOpen, ids => flip(ids, key))

    // ---- 默认排版：照待办文档的样子，不用边框；标签次要色、正文主色；条内小间距、条间大间距 ----
    const width = Math.max(24, e.props.bodyColumns)
    const INDENT = 2
    // 间距（单位是字符格，可以带小数）：条内行距 < 条与条之间（约 3 倍）< 大段标题上方
    // 这一版 Claude Code 只认数字，不认 xs/sm/md 这类档位名
    const GAP_IN = 0.4
    const GAP_ITEM = 1.2
    const GAP_SUB = 1.5
    const GAP_SECTION = 2.5
    // 一行「标签：正文」：标签次要色，正文主色；正文长了在自己那一列里折行
    const field = (k: string, label: string, value?: string, opts?: { accent?: boolean }) =>
      value ? (
        <Box key={k} flexDirection="row">
          <Text dimColor={!opts?.accent} color={opts?.accent ? 'success' : undefined}>
            {label}：
          </Text>
          <Box flexShrink={1}>
            <Text>{value}</Text>
          </Box>
        </Box>
      ) : null
    // 能点的文字：链接色（完成用 success，忽略用次要色）
    // 桌面版画原生按钮时会丢掉按钮里文字的颜色，所以在按钮外面放一个带颜色的「›」做记号（Button 外的 Text 颜色桌面版能画出来）；
    // 按钮里也放带颜色的文字、不设 label，终端里整段是彩色的
    const linkBtn = (key: string, label: string, run: () => unknown, tone: Tone = 'link') => {
      const color = tone === 'success' ? 'success' : tone === 'link' ? LINK : undefined
      return (
        <Box key={`lb-${key}`} flexDirection="row">
          <Text color={color} dimColor={tone === 'quiet'}>
            ›
          </Text>
          <Button key={key} plain onPress={() => run()}>
            <Text color={color} dimColor={tone === 'quiet'}>
              {label}
            </Text>
          </Button>
        </Box>
      )
    }
    const fileOf = (v: View) => (v.origin.type === 'file' ? fileList.find(x => x.key === (v.origin as { key: string }).key) : undefined)
    const ownerName = (v: View) => fileOf(v)?.owner ?? '维护这份清单的对话'
    const replyHint = (v: View) => `已复制，去${ownerName(v)}里粘贴`
    // 回复（spec 第 3 节）：先写一行 reply 事件，写进去就算送到；有 ownerSession 再直接发一份，让维护方马上看到
    const sendReply = async (v: View, said: string) => {
      const note = clip(said.trim(), 2000)
      if (!note) return
      const f = fileOf(v)
      if (!f) return
      const body = `关于 ${v.id}（${v.title}）：${note}`
      try {
        await appendEvent($, eventsPathOf(f.path), { id: v.id, action: 'reply', at: new Date(await $.clock.now()).toISOString(), note })
      } catch {
        const c = await $.ui.copy({ text: body, surface: e.surface })
        $.ui.toast(`没写进记账文件。${c.isCopied ? replyHint(v) : '复制也失败了'}`)
        return
      }
      await update($, replyFor, () => '')
      const to = f.ownerSession
      if (to) {
        try {
          const r = await $.session.send({ to, text: body })
          if (r.isDelivered) return $.ui.toast(`已发给${ownerName(v)}`)
        } catch {
          // 事件已经写了，维护方会读到
        }
      }
      $.ui.toast(`已记下，${ownerName(v)}下次同步时会看到`)
    }

    const adopt = async (v: View, sug: string) => {
      const note = `按建议：${clip(sug, 60)}`
      if (v.origin.type === 'chat') {
        await setStatus($, v.origin.item.id, 'done', note)
        $.ui.toast(`${v.id} 已按建议办完`)
        return
      }
      if (!(await markFileItem($, v.origin.key, v.id, 'done', note))) return
      const to = fileOf(v)?.ownerSession
      if (!to) return $.ui.toast(`${v.id} 已按建议办完，${ownerName(v)}下次同步时会看到`)
      let reason = ''
      try {
        const r = await $.session.send({ to, text: `关于 ${v.id}（${v.title}）：我采纳建议——${sug}` })
        if (r.isDelivered) return $.ui.toast(`${v.id} 已采纳建议，已告诉${ownerName(v)}`)
        reason = r.reason
      } catch (err) {
        reason = String(err).slice(0, 80)
      }
      $.ui.toast(`${v.id} 已记下采纳；消息没发出去（${clip(reason, 200)}），${ownerName(v)}下次同步时会看到`)
    }

    const itemView = (v: View, n: number | string) => {
      // 默认展开；collapsedItems 里记的是被收起的条目
      const isOpenDetail = !collapsedIds.includes(v.key)
      const isFwdOpen = fwdIds.includes(v.key)
      const chat = v.origin.type === 'chat' ? v.origin.item : undefined
      const here = chat ? chat.sessionId === sessionId : false
      const fwd = v.forward ?? ''
      const fwdLines = fwd.split('\n').filter(l => l.trim() !== '')
      const isLongFwd = fwdLines.length > 2 || fwd.length > 140
      const shownFwd = isFwdOpen || !isLongFwd ? fwdLines : [clip(fwdLines.slice(0, 2).join(' '), 140)]
      const fileKey = v.origin.type === 'file' ? v.origin.key : ''
      // 操作：一行安静的次要色文字按钮，没有主按钮
      const actions: { key: string; label: string; run: () => unknown; tone?: Tone }[] = []
      if (v.kind === 'ask' && fwd) {
        actions.push({
          key: `copy-${v.key}`,
          label: '复制转发',
          run: async () => {
            const r = await $.ui.copy({ text: fwd, surface: e.surface })
            $.ui.toast(r.isCopied ? `已复制 ${v.id} 的转发文字` : '复制失败')
          },
        })
      }
      if (v.kind === 'ask' && chat && !chat.manual && !fwd) {
        actions.push({ key: `draft-${v.key}`, label: '起草转发', run: () => $.clock.after(0, () => bg(draftForward($, chat.id))) })
      }
      // 要定的事有建议：一键采纳 = 按建议办完；记账文件的事项同时告诉维护它的会话
      const sug = v.suggestion
      if (v.kind === 'decide' && sug && v.isOpen && (fileKey || chat)) {
        actions.push({ key: `adopt-${v.key}`, label: '采纳建议', tone: 'success', run: () => adopt(v, sug) })
      }
      if (fileKey) {
        actions.push({ key: `done-${v.key}`, label: '完成', tone: 'success', run: () => markFileItem($, fileKey, v.id, 'done') })
        actions.push({ key: `dismiss-${v.key}`, label: '忽略', tone: 'quiet', run: () => markFileItem($, fileKey, v.id, 'dismiss') })
      }
      if (chat) {
        actions.push({ key: `done-${v.key}`, label: '完成', tone: 'success', run: () => setStatus($, chat.id, 'done') })
        actions.push({ key: `dismiss-${v.key}`, label: '忽略', tone: 'quiet', run: () => setStatus($, chat.id, 'dismissed') })
      }
      const replyText = `关于 ${v.id}（${v.title}）：`
      if (fileKey !== ME_KEY) actions.push({
        key: `reply-${v.key}`,
        label: '回复',
        run: async () => {
          if (!fileKey) return $.prompt.fill({ text: replyText, mode: 'insert' })
          // 记账文件的条目：在这一条下面展开输入框，回车写进事件文件（有 ownerSession 时同时发过去）
          return update($, replyFor, cur => (cur === v.key ? '' : v.key))
        },
      })
      if (isOpenDetail && v.kind === 'ask' && chat && !chat.manual && fwd) {
        actions.push({ key: `redraft-${v.key}`, label: '重新起草', run: () => $.clock.after(0, () => bg(draftForward($, chat.id))) })
      }
      if (isOpenDetail && here && chat?.sourceUuid) {
        actions.push({
          key: `goto-${v.key}`,
          label: '定位',
          run: async () => {
            const r = await $.ui.scroll({ to: { requestId: chat.sourceUuid as string }, block: 'center' })
            if ('deny' in r) $.ui.toast(`无法定位：${String(r.deny)}`)
          },
        })
      }

      // 要问的事：挂了一天以上就在编号旁写「已等 N 天」，三天起用黄色
      const waited = v.isOpen && v.kind === 'ask' ? daysWaiting(v.since, now) : 0
      const waitText = waited > 0 ? `已等 ${waited} 天` : ''
      const isFresh = v.isOpen && freshMap[v.key] !== undefined && now - (freshMap[v.key] as number) < FRESH_FOR
      const idCols = cols(v.id) + 2 + (waitText ? cols(waitText) + 1 : 0) + (isFresh ? 3 : 0)
      const arrow = isOpenDetail ? ' ▾' : ' ▸'
      const titleRoom = width - idCols - 2
      const isClipped = cols(`${n}. ${v.title}`) > titleRoom

      return (
        <Box key={`it-${v.key}`} flexDirection="column" marginTop={GAP_ITEM} rowGap={GAP_IN}>
          <Box flexDirection="row" columnGap={1}>
            <Box flexGrow={1} flexShrink={1}>
              <Box flexDirection="row" columnGap={isFresh ? 1 : 0}>
                {isFresh && <Text color="success">新</Text>}
                <Button key={`open-${v.key}`} plain onPress={() => toggleDetail(v.key)}>
                  <Text bold>{clipCols(`${n}. ${v.title}`, titleRoom)}</Text>
                </Button>
                <Text color={LINK}>{arrow}</Text>
              </Box>
            </Box>
            {waitText && (
              <Text color={waited >= 3 ? 'warning' : undefined} dimColor={waited < 3}>
                {waitText}
              </Text>
            )}
            <Text dimColor>{v.id}</Text>
          </Box>
          <Box flexDirection="column" paddingLeft={INDENT} rowGap={GAP_IN}>
            {isOpenDetail && isClipped && <Text bold>{v.title}</Text>}
            {v.kind === 'ask' && field(`who-${v.key}`, '找谁', v.who)}
            {v.kind === 'later' && field(`when-${v.key}`, '什么时候', v.when)}
            {/* 背景一律全文：一行的照常，多行的按 Markdown */}
            {v.background && !v.background.includes('\n') && field(`bg-${v.key}`, '背景', v.background)}
            {v.background && v.background.includes('\n') && (
              <Box key={`bgm-${v.key}`} flexDirection="column">
                <Text dimColor>背景：</Text>
                <Markdown text={v.background} />
              </Box>
            )}
            {v.kind === 'ask' && field(`exp-${v.key}`, '要对方回', v.expect)}
            {v.kind === 'decide' && field(`opt-${v.key}`, '可选', v.options)}
            {v.kind === 'decide' && field(`sug-${v.key}`, '建议', v.suggestion, { accent: true })}
            {v.kind === 'later' && field(`why-${v.key}`, '为什么要你点头', v.why)}
            {isOpenDetail && (
              <Box key={`detail-${v.key}`} flexDirection="column" rowGap={GAP_IN}>
                {v.links.map((l, i) => (
                  <Box key={`lkl-${v.key}-${i}`} flexDirection="row">
                    <Text dimColor>{l.label}：</Text>
                    <Link href={l.url} label="打开 ↗" />
                  </Box>
                ))}
                {chat && !here && chat.sessionLabel && field(`src-${v.key}`, '来自', `「${chat.sessionLabel}」`)}
                {v.kind === 'ask' && fwd && (
                  <Box flexDirection="column" marginTop={GAP_IN}>
                    <Text dimColor>可直接转发：</Text>
                    <Markdown text={shownFwd.map(l => `> ${l}`).join('\n>\n')} />
                    {isLongFwd && (
                      linkBtn(`fwdmore-${v.key}`, isFwdOpen ? '收起 ▴' : '展开全文 ▾', () => toggleFwd(v.key))
                    )}
                  </Box>
                )}
              </Box>
            )}
            <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={2} marginTop={GAP_IN}>
              {actions.map(a => linkBtn(a.key, a.label, () => a.run(), a.tone))}
            </Box>
            {replyingTo === v.key && (
              <Box key={`reply-box-${v.key}`} flexDirection="column" marginTop={GAP_IN}>
                <Input
                  key={`reply-input-${v.key}`}
                  rows={3}
                  placeholder={`写给${ownerName(v)}，回车发送`}
                  submitLabel="发送"
                  autoFocus
                  onSubmit={value => sendReply(v, value)}
                />
              </Box>
            )}
          </Box>
        </Box>
      )
    }

    // 已办完：收起时是一行概况；「展开全部」后每条都是详情（替换概况，不并存）
    const doneView = (v: View, detailed: boolean) => {
      const mark = v.origin.type === 'file' ? v.origin.mark : undefined
      const chat = v.origin.type === 'chat' ? v.origin.item : undefined
      const fileKey = v.origin.type === 'file' ? v.origin.key : ''
      const date = v.closedAt ? fmtTime(v.closedAt).slice(0, 5) : ''
      const undo = mark ? (
        linkBtn(`undo-${v.key}`, '撤销', () => markFileItem($, fileKey, v.id, 'undo'))
      ) : chat ? (
        linkBtn(`reopen-${v.key}`, '恢复', () => setStatus($, chat.id, 'open'))
      ) : null
      if (!detailed) {
        const text = !v.closedText ? v.title : v.closedText.length < 10 ? `${v.title}：${v.closedText}` : v.closedText
        return (
          <Box key={`done-row-${v.key}`} flexDirection="row" columnGap={1}>
            <Box flexGrow={1} flexShrink={1}>
              <Text dimColor wrap="truncate-end">
                {date ? `${date}：` : ''}
                {text}
              </Text>
            </Box>
            {undo}
          </Box>
        )
      }
      return (
        <Box key={`done-detail-${v.key}`} flexDirection="column" marginTop={GAP_ITEM} rowGap={GAP_IN}>
          <Box flexDirection="row" columnGap={1}>
            <Box flexGrow={1} flexShrink={1}>
              <Text bold>
                {date ? `${date}　` : ''}
                {v.title}
              </Text>
            </Box>
            <Text dimColor>{v.id}</Text>
          </Box>
          <Box flexDirection="column" paddingLeft={INDENT} rowGap={GAP_IN}>
            {field(`dn-${v.key}`, '办完', v.closedText)}
            {v.background && (
              <Box flexDirection="column">
                <Text dimColor>背景：</Text>
                <Markdown text={v.background} />
              </Box>
            )}
            {v.links.map((l, i) => (
              <Box key={`dl-${v.key}-${i}`} flexDirection="row">
                <Text dimColor>{l.label}：</Text>
                <Link href={l.url} label="打开 ↗" />
              </Box>
            ))}
            {undo}
          </Box>
        </Box>
      )
    }

    const groupView = (key: string) => {
      const vs = groups.get(key) ?? []
      const open = vs.filter(v => v.isOpen)
      const name = nameOf(key)
      const enabled = isOn(key)
      const f = fileList.find(x => x.key === key)
      const isFileGroup = Boolean(cfgOf(all, key).mode === 'file' && f)
      const asks = open.filter(v => v.kind === 'ask')
      const decides = open.filter(v => v.kind === 'decide')
      const laters = open.filter(v => v.kind === 'later')
      const recent = vs.filter(v => !v.isOpen).sort((a, b) => b.closedAt - a.closedAt)
      // 已办完只有一种列表：默认前几行，展开后是全部行（替换，不是追加）
      const shownDone = withClosed ? recent : recent.slice(0, DONE_SHOWN)

      let meta = null
      let docLink = null
      if (key === ME_KEY) {
        meta = <Text dimColor>你手动加的，存在 ~/{ME_FILE}</Text>
      } else if (isFileGroup && f) {
        const updated = f.updatedAt ? Date.parse(f.updatedAt) : NaN
        const isStale = Number.isNaN(updated) || now - updated > DAY
        if (f.doc) docLink = <Link key={`doc-${key}`} href={f.doc.url} label={`打开${/^[A-Za-z0-9]/.test(f.doc.label ?? '') ? ' ' : ''}${f.doc.label ?? '外部文档'} ↗`} />
        meta =
          f.state === 'missing' ? (
            <>
              {dot('yellow', '留意')}
              <Text color="warning">还没有记账文件（{f.path}）</Text>
            </>
          ) : f.state === 'bad' ? (
            <>
              {dot('red', '紧急')}
              <Text color="error">记账文件读不了：{f.error}</Text>
            </>
          ) : (
            <>
              {isStale && dot('yellow', '留意：超过 24 小时没更新')}
              <Text dimColor={!isStale} color={isStale ? 'warning' : undefined}>
                最后更新 {Number.isNaN(updated) ? '未知' : fmtTime(updated)}
                {isStale ? '（超过 24 小时没更新）' : ''}
              </Text>
            </>
          )
      } else {
        const m = cfgOf(all, key).mode
        meta = (
          <>
            {!enabled && m === 'off' && vs.some(isManual) ? null : !enabled && dot('gray', '关闭')}
            <Text dimColor>{m === 'extract' ? `自动抽取，存在 ~/${EXTRACT_FILE}` : vs.some(isManual) ? '手动添加' : '来源已关闭'}</Text>
          </>
        )
      }
      const heading = (k: string, label: string, n: number) => (
        <Text key={k} bold>
          {label} <Text dimColor>· {n}</Text>
        </Text>
      )

      return (
        <Box key={`group-${key}`} flexDirection="column" marginBottom={2}>
          <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={1}>
            <Text bold dimColor={!enabled && !vs.some(isManual)}>
              {name}
            </Text>
            {meta}
            <Box flexGrow={1} />
            {docLink}
          </Box>
          {open.length === 0 && (
            <Box flexDirection="row" alignItems="center" columnGap={1} marginTop={1}>
              {dot('green', '通过')}
              <Text dimColor>{name} 没有待你处理的事</Text>
            </Box>
          )}

          {asks.length > 0 && (
            <Box flexDirection="column" marginTop={GAP_SECTION}>
              {heading(`h1-${key}`, '一、需要你去问 / 回复的', asks.length)}
              {asks.map((v, i) => itemView(v, i + 1))}
            </Box>
          )}

          {decides.length + laters.length > 0 && (
            <Box flexDirection="column" marginTop={GAP_SECTION}>
              {heading(`h2-${key}`, '二、需要你决定的', decides.length + laters.length)}
              {decides.length > 0 && (
                <Box flexDirection="column" marginTop={GAP_SUB}>
                  <Text bold dimColor>
                    A. 现在就能定
                  </Text>
                  {decides.map((v, i) => itemView(v, `A${i + 1}`))}
                </Box>
              )}
              {laters.length > 0 && (
                <Box flexDirection="column" marginTop={GAP_SUB}>
                  <Text bold dimColor>
                    B. 到时请你点头
                  </Text>
                  {laters.map((v, i) => itemView(v, `B${i + 1}`))}
                </Box>
              )}
            </Box>
          )}

          {recent.length > 0 && (
            <Box flexDirection="column" marginTop={GAP_SECTION}>
              <Box flexDirection="row" alignItems="center" columnGap={1}>
                {dot('green', '已办完')}
                {heading(`h3-${key}`, '三、最近已办完', recent.length)}
              </Box>
              <Box flexDirection="column" paddingLeft={INDENT} marginTop={GAP_IN}>
                {shownDone.map(v => doneView(v, withClosed))}
                {recent.length > DONE_SHOWN &&
                  linkBtn(`toggle-closed-${key}`, withClosed ? '收起 ▴' : `展开全部（${recent.length}）▾`, () => update($, showClosed, v => !v))}
              </Box>
            </Box>
          )}
        </Box>
      )
    }

    // ---- 来源小节 ----
    const enabledCount = known.filter(p => isOn(p.key)).length
    const sourcesBox = (
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>来源</Text>
        <Text dimColor>
          哪些项目往面板里写待办，默认都关闭。读记账文件：只读一个 JSON 文件（谁写都行，格式见 README），不花额度。自动抽取：用模型读这个项目的对话，花少量额度（/katheryne model 可换模型）。手动添加的条目不受这里影响。
        </Text>
        {known.map(p => {
          const c = cfgOf(all, p.key)
          return (
            <Box key={`src-${p.key}`} flexDirection="column" marginTop={1}>
              <Box flexDirection="row" alignItems="center" columnGap={1} flexWrap="wrap">
                {dot(c.mode === 'off' ? 'gray' : 'green', c.mode === 'off' ? '关闭' : '开启')}
                <Text bold>{p.name}</Text>
                <Select
                  key={`srcsel-${p.name}`}
                  value={c.mode}
                  options={[
                    { value: 'off', label: '关闭' },
                    { value: 'file', label: '读记账文件（不花额度）' },
                    { value: 'extract', label: '自动抽取（花少量额度）' },
                  ]}
                  onSelect={value => {
                    if (value === 'off' || value === 'file' || value === 'extract') bg(setSource($, p.key, value))
                    if (value === 'extract') $.ui.toast(`已开启：会用模型读「${p.name}」的对话，花少量额度`)
                    if (value === 'file') $.ui.toast(`记账文件：~/${defaultFile(p.key)}，可用 /katheryne-source ${p.name} file <路径> 改`)
                  }}
                />
              </Box>
              {c.mode === 'file' && (
                <Text dimColor>
                  {c.file}
                </Text>
              )}
            </Box>
          )
        })}
        <Box flexDirection="row" flexWrap="wrap" gap={1} marginTop={1}>
          {linkBtn('toggle-off', withOff ? '隐藏已关闭来源' : `显示已关闭来源${hiddenCount ? `（${hiddenCount} 项）` : ''}`, () => update($, showOff, v => !v))}
        </Box>
      </Box>
    )

    // ---- 手动加一条 ----
    const addBox = (
      <Box flexDirection="row" columnGap={1} alignItems="center" marginBottom={1}>
        <Select
          key="add-kind"
          value={kindToAdd}
          options={[
            { value: 'ask', label: '要问' },
            { value: 'decide', label: '要定' },
            { value: 'later', label: '到时' },
          ]}
          onSelect={value => update($, addKind, () => value)}
        />
        <Box flexGrow={1} flexShrink={1}>
          <Input
            key="add-title"
            placeholder="加一条，回车添加"
            submitLabel="添加"
            autoFocus
            onSubmit={async value => {
              const title = value.trim()
              if (!title) return
              const kind = kindToAdd === 'decide' || kindToAdd === 'later' ? kindToAdd : 'ask'
              await addManual($, kind, title)
              await update($, showAdd, () => false)
            }}
          />
        </Box>
      </Box>
    )

    // ---- 第一次打开：一个来源都没开、也没有手动条目 ----
    const here = projectKey(root)
    const guide = (
      <Box flexDirection="column">
        <Text bold>Katheryne 还没有东西可列。选一种开始：</Text>
        <Box flexDirection="column" marginTop={1}>
          <Text>· 从对话里自动整理（花少量额度）</Text>
          <Box paddingLeft={2}>
            {linkBtn('guide-extract', `在「${basename(here)}」开启自动抽取`, () => bg(setSource($, here, 'extract')))}
          </Box>
          <Text>· 读一个记账文件（JSON，谁写都行，格式见 README）</Text>
          <Box paddingLeft={2}>
            {linkBtn('guide-file', '指定记账文件', () => $.prompt.fill({ text: `/katheryne-source ${basename(here)} file ~/${defaultFile(here)}`, mode: 'replace' }))}
          </Box>
          <Text>· 自己手动加</Text>
          <Box paddingLeft={2}>
            {linkBtn('guide-add', '手动加一条', () => update($, showAdd, () => true))}
          </Box>
        </Box>
      </Box>
    )

    const statusLine = isBusy ? '正在整理对话…' : msg || cross

    return (
      <Box flexDirection="column">
        {/* 顶部：总计数 + 操作 */}
        <Box flexDirection="row" flexWrap="wrap" alignItems="center" gap={1}>
          <Text key="top-counts" dimColor>
            要问 <Text bold>{count(visibleOpen, 'ask')}</Text> · 要定 <Text bold>{count(visibleOpen, 'decide')}</Text> · 到时{' '}
            <Text bold>{count(visibleOpen, 'later')}</Text>
          </Text>
          <Box key="top-spacer" flexGrow={1} />
          {linkBtn('toggle-sources', `来源 · ${enabledCount} 开 ${withSources ? '▴' : '▾'}`, async () => {
              if (!withSources) bg(refreshProjects($))
              await update($, showSources, v => !v)
            })}
          {linkBtn('toggle-add', isAdding ? '取消' : '＋', () => update($, showAdd, v => !v))}
          {linkBtn('scan', '刷新', () => {
              $.clock.after(0, () => {
                bg(refreshProjects($, { light: true }))
                bg(loadFiles($, { force: true }))
                bg(extract($, { fresh: true }))
                bg(crossScan($))
              })
            })}
        </Box>
        {statusLine ? (
          <Text dimColor>
            {statusLine}
          </Text>
        ) : null}
        <Box marginTop={1} flexDirection="column">
          {isAdding && addBox}
          {withSources && sourcesBox}
          {order.length === 0 && !isAdding && guide}
          {order.map(k => groupView(k))}
        </Box>
      </Box>
    )
  })
}
