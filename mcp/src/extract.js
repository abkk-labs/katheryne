/**
 * 自动抽取（spec 第 8 节）：用模型读宿主自己的对话，把要用户本人出面的事写进
 * ~/.katheryne/extract-<宿主>.json。这一份的维护方就是插件自己：界面上的动作直接改文件，
 * 别的宿主写来的事件也由插件应用回文件。
 *
 * 读对话、调模型的部分和宿主有关，由调用方注入（见 codex/src/codex-data.js）。
 */

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { DAY, KINDS, clip, nextManualId, pruneManualDone } from './core.js'
import { eventsPathOf, loadStateFile, readJsonFile, saveStateFile, statePathOf, writeJsonFile } from './io.js'
import { withFileLock } from './lock.js'

export const EXTRACT_BUDGET = 16_000
const MESSAGE_MAX = 3_000
const NEW_THREAD_WINDOW = DAY

export const EXTRACT_SYSTEM = `你是一个"待办整理员"，替用户维护一份待办清单。你会看到一段用户与 AI 助手的对话片段，以及清单里现有的未完成事项。
只找出需要【用户本人】亲自处理的事项，分三类：
- ask（需要你去问 / 回复的）：用户要去找其他人（同事、运维、后端、运营、上级、外部合作方等）询问、回复、转发、催进度、确认。
- decide（现在就能定）：AI 或他人在等用户拍板、选择、确认，现在就能回答。
- later（到时请你点头）：要等某个时间点或某个前提满足后，用户才需要点头（如"等抽样跑完再定""12-03 之后删除前再确认"）。

不要提取：AI 自己会做的事；已在对话中得到答复/解决的；泛泛建议；纯技术细节。宁缺毋滥。
不要重复已有事项（即使措辞不同，说的是同一件事也算重复）。如果对话显示某个已有事项已处理（用户做了决定、说已经发了/问了、或针对该编号作了回复），放进 resolved，并用一句话写结果。

字段要求（都用中文，简洁、写给用户本人看，用"你"称呼）：
- title：一句话标题，不超过 30 字。
- background：一两句话说清来龙去脉，不超过 120 字。
- ask 填 who（找谁）、expect（要对方回什么）、forward（可直接复制转发给对方的完整文字；对话里如果已有拟好的转发文字就原样照抄，没有就根据对话事实写一段礼貌、可直接发出的消息，带上对话里出现的相关链接）。
- decide 填 options（可选项，用" / "分隔）、suggestion（AI 的建议，若对话里有）。
- later 填 when（什么时候/什么条件下）、why（为什么要你点头，如"删除不可逆"）。
- 用不到的字段填空字符串。
- links：对话里出现过的、与该事项相关的 http(s) 链接（没有就空数组）。
- msg：来源消息编号（如 "m3"）。

只输出 JSON：{"items":[...],"resolved":[{"id":"D-3","note":"你选了按建议处理"}]}。没有任何变化时输出 {"items":[],"resolved":[]}。`

export const DRAFT_SYSTEM = '你替用户起草一段发给同事的工作消息（工作聊天私聊）。要求：中文，礼貌、简洁、直接说事，写清楚需要对方做什么、回什么；只用给出的事实，不要编造数字、时间或结论；不确定的地方用「（待补充：…）」标出来；有链接就带上。只输出消息正文，不要任何解释。'

const TEXT = { type: 'string' }

/** 给 --output-schema 用：结构化输出要求每个字段都列在 required 里。 */
export const EXTRACT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items', 'resolved'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'title', 'background', 'who', 'expect', 'forward', 'options', 'suggestion', 'when', 'why', 'links', 'msg'],
        properties: {
          kind: { type: 'string', enum: KINDS },
          title: TEXT,
          background: TEXT,
          who: TEXT,
          expect: TEXT,
          forward: TEXT,
          options: TEXT,
          suggestion: TEXT,
          when: TEXT,
          why: TEXT,
          links: { type: 'array', items: TEXT },
          msg: TEXT,
        },
      },
    },
    resolved: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'note'],
        properties: { id: TEXT, note: TEXT },
      },
    },
  },
}

export function extractPathOf(ledgerDir, hostId) {
  return join(ledgerDir, `extract-${hostId}.json`)
}

/** 模型输出里取第一个 { 到最后一个 } 之间的 JSON。 */
export function parseModelJson(text) {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(text.slice(start, end + 1))
    return value && typeof value === 'object' ? value : undefined
  } catch {
    return undefined
  }
}

function str(value, max) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? clip(text, max) : undefined
}

function describe(item) {
  const parts = [`${item.id} ${item.title}`]
  if (item.who) parts.push(`找谁：${item.who}`)
  if (item.when) parts.push(`时间：${item.when}`)
  if (item.background) parts.push(`背景：${clip(item.background, 80)}`)
  return parts.join('；')
}

/**
 * 从最新的消息往前取，总长不超过 budget。返回带编号的片段和编号到消息 id 的对应。
 * @param {{ role: 'user'|'assistant', text: string, id?: string }[]} rows 按时间顺序
 */
export function pickRecent(rows, budget = EXTRACT_BUDGET) {
  const picked = []
  const tags = new Map()
  let left = budget
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    const body = clip(row.text.trim(), MESSAGE_MAX)
    if (!body) continue
    if (left - body.length < 0) break
    left -= body.length
    const tag = `m${index + 1}`
    if (row.id) tags.set(tag, row.id)
    picked.unshift(`[${tag}] ${row.role === 'user' ? '用户' : 'AI'}：${body}`)
  }
  return { picked, tags }
}

export function buildExtractPrompt({ picked, openItems, label }) {
  const openText = openItems.length === 0 ? '（无）' : openItems.map(describe).join('\n')
  return `${EXTRACT_SYSTEM}\n\n【清单里现有的未完成事项】\n${openText}\n\n【新的对话片段，来自会话「${label}」】\n${picked.join('\n\n')}`
}

export function buildDraftPrompt(item) {
  const facts = [
    `事项：${item.title}`,
    item.who ? `对象：${item.who}` : '',
    item.background ? `背景：${item.background}` : '',
    item.expect ? `希望对方回：${item.expect}` : '',
    Array.isArray(item.links) && item.links.length
      ? `相关链接：${item.links.map(link => (typeof link === 'string' ? link : link?.url)).filter(Boolean).join(' ')}`
      : '',
  ].filter(Boolean).join('\n')
  return `${DRAFT_SYSTEM}\n\n${facts}`
}

/**
 * 把一次抽取结果合并进文件内容（纯函数）。
 * 已有的未完成事项按 resolved 办完；标题和已有未完成事项一样的新条目跳过。
 */
export function mergeExtraction(items, parsed, meta, now) {
  const at = new Date(now).toISOString()
  const resolved = new Map()
  for (const entry of Array.isArray(parsed.resolved) ? parsed.resolved : []) {
    if (typeof entry === 'string') resolved.set(entry.trim(), undefined)
    else if (entry && typeof entry.id === 'string') resolved.set(entry.id.trim(), str(entry.note, 80))
  }
  let closed = 0
  let next = items.map(item => {
    if (item?.status !== 'open' || !resolved.has(item.id)) return item
    if (meta.project && item.project && item.project !== meta.project) return item
    closed += 1
    return { ...item, status: 'done', doneAt: at, doneNote: resolved.get(item.id) ?? '对话里已处理' }
  })

  const added = []
  for (const raw of Array.isArray(parsed.items) ? parsed.items : []) {
    const kind = KINDS.includes(raw?.kind) ? raw.kind : undefined
    const title = str(raw?.title, 60)
    if (!kind || !title) continue
    if (next.some(item => item?.status === 'open' && item.title === title)) continue
    const links = Array.isArray(raw.links)
      ? raw.links.filter(link => typeof link === 'string' && /^https?:\/\//i.test(link)).slice(0, 5).map(url => ({ url }))
      : []
    const item = {
      id: nextManualId(next, kind),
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
      since: at,
      status: 'open',
      project: meta.project,
      session: meta.session,
      sourceMessage: typeof raw.msg === 'string' ? meta.tags?.get(raw.msg.trim()) : undefined,
    }
    for (const key of Object.keys(item)) if (item[key] === undefined) delete item[key]
    next = [...next, item]
    added.push(item)
  }
  return { items: next, added, closed }
}

/** 应用一条事件到条目（插件自己维护的那份）。返回新数组；认不出的事件原样返回。 */
export function applyEventToItems(items, event) {
  const index = items.findIndex(item => item?.id === event?.id)
  if (index < 0) return items
  const item = items[index]
  let next
  if (event.action === 'done' || event.action === 'dismiss') {
    if (item.status === 'done') return items
    const doneNote = typeof event.note === 'string' && event.note
      ? event.note
      : event.action === 'done' ? '已完成' : '已忽略'
    next = { ...item, status: 'done', doneAt: typeof event.at === 'string' ? event.at : new Date().toISOString(), doneNote }
  } else if (event.action === 'undo') {
    const { doneAt: _doneAt, doneNote: _doneNote, ...rest } = item
    next = { ...rest, status: 'open' }
  } else {
    return items
  }
  return items.map((candidate, i) => (i === index ? next : candidate))
}

/**
 * 插件自己维护的那份记账文件。所有改动都在锁里读、改、整份写回；读不懂时不写。
 */
export class ExtractLedger {
  /**
   * @param {{ path: string, owner: string, stateDir: string, clock?: () => number }} options
   */
  constructor({ path, owner, stateDir, clock }) {
    this.path = path
    this.owner = owner
    this.stateDir = stateDir
    this.now = clock ?? (() => Date.now())
    this.lockPath = join(stateDir, 'extract-file.lock')
    this.offsetPath = join(stateDir, 'extract-events-offset.json')
  }

  async read() {
    try {
      const read = await readJsonFile(this.path)
      if (!read.found) return { status: 'missing', value: { items: [] } }
      const value = read.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return { status: 'bad', reason: '顶层不是对象' }
      return { status: 'ok', value: { ...value, items: Array.isArray(value.items) ? value.items : [] } }
    } catch (error) {
      return { status: 'bad', reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 在锁里读、改、写。change 返回新的 items 数组；返回 null 表示不用写。
   * @param {(items: object[], now: number) => object[] | null} change
   */
  async update(change) {
    const locked = await withFileLock(this.lockPath, async () => {
      const read = await this.read()
      if (read.status === 'bad') return { ok: false, error: `${this.path} 现在读不懂，这次没改，免得覆盖掉已有的条目；稍后再试` }
      const now = this.now()
      const items = change(read.value.items, now)
      if (items === null) return { ok: true, changed: false }
      const { ownerSession: _ownerSession, ...rest } = read.value
      await writeJsonFile(this.path, {
        ...rest,
        owner: this.owner,
        updatedAt: new Date(now).toISOString(),
        items: pruneManualDone(items, now),
      })
      return { ok: true, changed: true, created: read.status === 'missing' }
    })
    return locked.ok ? locked.value : { ok: false, error: '抽取文件正被另一个进程改，稍后再试' }
  }

  /** 完成 / 忽略 / 采纳建议 / 撤销：直接改文件，不写事件（spec 第 8 节）。 */
  async mark(id, action, suggestionNote) {
    let error
    const result = await this.update((items, now) => {
      const item = items.find(candidate => candidate?.id === id)
      if (!item) {
        error = '找不到这一条'
        return null
      }
      if (action === 'adopt') {
        if (item.kind !== 'decide' || typeof item.suggestion !== 'string' || !item.suggestion.trim()) {
          error = '这一条没有建议'
          return null
        }
        return applyEventToItems(items, { id, action: 'done', at: new Date(now).toISOString(), note: suggestionNote ?? `按建议：${clip(item.suggestion, 60)}` })
      }
      if ((action === 'done' || action === 'dismiss') && item.status === 'done') {
        error = '这一条已经办完了'
        return null
      }
      if (action === 'undo' && item.status !== 'done') {
        error = '这一条没有办完，不用撤销'
        return null
      }
      return applyEventToItems(items, { id, action, at: new Date(now).toISOString() })
    })
    if (error) return { ok: false, error }
    return result
  }

  async setForward(id, text) {
    let error
    const result = await this.update(items => {
      if (!items.some(item => item?.id === id)) {
        error = '找不到这一条'
        return null
      }
      return items.map(item => (item?.id === id ? { ...item, forward: text } : item))
    })
    if (error) return { ok: false, error }
    return result
  }

  async merge(parsed, meta) {
    let outcome = { added: [], closed: 0 }
    const result = await this.update((items, now) => {
      outcome = mergeExtraction(items, parsed, meta, now)
      if (outcome.added.length === 0 && outcome.closed === 0) return null
      return outcome.items
    })
    if (!result.ok) return result
    return { ok: true, added: outcome.added, closed: outcome.closed, created: result.created === true }
  }

  /**
   * 别的宿主对这份文件点了完成等，会在旁边的 events 文件追加一行；这里把新事件应用回文件。
   * 读到哪个字节记在本宿主的状态目录里。
   */
  async consumeEvents() {
    const eventsPath = eventsPathOf(this.path)
    let info
    try {
      info = await stat(eventsPath)
    } catch {
      return { applied: 0 }
    }
    const saved = (await loadStateFile(this.offsetPath)) ?? {}
    const offset = Number.isInteger(saved.offset) && saved.offset <= info.size ? saved.offset : 0
    if (offset === info.size) return { applied: 0 }
    const buffer = await readFile(eventsPath)
    const end = buffer.lastIndexOf(0x0a) + 1
    if (end <= offset) return { applied: 0 }
    const events = []
    for (const line of buffer.subarray(offset, end).toString('utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        events.push(JSON.parse(line))
      } catch {
        // 坏行跳过
      }
    }
    let applied = 0
    const result = await this.update(items => {
      let next = items
      for (const event of events) {
        const after = applyEventToItems(next, event)
        if (after !== next) applied += 1
        next = after
      }
      return applied > 0 ? next : null
    })
    if (!result.ok) return { applied: 0, error: result.error }
    await saveStateFile(this.offsetPath, { offset: end })
    return { applied }
  }

  /**
   * 第一次写出这份文件时，给本宿主的显示状态预先写上 seen: []，
   * 这样第一批抽出来的条目也算新事项、会提醒（spec 第 5 节「第一次运行不提醒」针对的是装上时已有的条目）。
   */
  async seedSeenState() {
    const path = statePathOf(this.path, this.stateDir)
    if ((await loadStateFile(path)) !== undefined) return
    await saveStateFile(path, { version: 1, seen: [], firstSeen: {}, fresh: {}, marks: {} })
  }
}

/**
 * 抽取的开关、模型、每个对话读到哪里。存在本宿主的状态目录，所有进程共用。
 */
export class ExtractSettings {
  constructor(stateDir) {
    this.path = join(stateDir, 'extract.json')
    this.lockPath = join(stateDir, 'extract-settings.lock')
  }

  async load() {
    const raw = (await loadStateFile(this.path)) ?? {}
    return {
      projects: raw.projects && typeof raw.projects === 'object' ? raw.projects : {},
      cursors: raw.cursors && typeof raw.cursors === 'object' ? raw.cursors : {},
      model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
      lastCross: typeof raw.lastCross === 'number' ? raw.lastCross : 0,
      lastRun: raw.lastRun && typeof raw.lastRun === 'object' ? raw.lastRun : null,
    }
  }

  async change(fn) {
    const locked = await withFileLock(this.lockPath, async () => {
      const current = await this.load()
      const next = fn(current) ?? current
      await saveStateFile(this.path, next)
      return next
    })
    if (!locked.ok) throw new Error('抽取设置正被另一个进程改，稍后再试')
    return locked.value
  }
}

/**
 * 抽取的调度：按项目开关、按对话游标，读新消息交给模型，合并进记账文件。
 */
export class Extractor {
  /**
   * @param {object} options
   * @param {string} options.stateDir
   * @param {ExtractLedger} options.ledger
   * @param {{ listThreads(cwd: string): Promise<{id: string, title: string, updatedAtMs: number}[]>,
   *           readMessages(threadId: string, afterOrdinal: number): Promise<{ rows: {role: string, text: string, id?: string}[], lastOrdinal: number }>,
   *           threadInfo(threadId: string): Promise<{id: string, cwd: string, title: string, updatedAtMs: number} | null> }} options.data
   * @param {{ run(prompt: string, options: { model: string, schema?: object }): Promise<string>, defaultModel(): Promise<string> }} options.model
   * @param {() => number} [options.clock]
   */
  constructor({ stateDir, ledger, data, model, clock }) {
    this.stateDir = stateDir
    this.ledger = ledger
    this.data = data
    this.model = model
    this.settings = new ExtractSettings(stateDir)
    this.now = clock ?? (() => Date.now())
    this.runLock = join(stateDir, 'extract-run.lock')
  }

  async modelName() {
    const settings = await this.settings.load()
    return settings.model ?? (await this.model.defaultModel())
  }

  async enabledProjects() {
    const settings = await this.settings.load()
    return Object.entries(settings.projects).filter(([, value]) => value?.enabled).map(([cwd]) => cwd)
  }

  async setProject(cwd, enabled) {
    const now = this.now()
    return this.settings.change(current => {
      const projects = { ...current.projects }
      if (enabled) projects[cwd] = { enabled: true, enabledAt: projects[cwd]?.enabled ? projects[cwd].enabledAt : now }
      else delete projects[cwd]
      return { ...current, projects }
    })
  }

  async setModel(name) {
    const model = typeof name === 'string' && name.trim() ? name.trim() : null
    return this.settings.change(current => ({ ...current, model }))
  }

  /**
   * 整理一个对话里游标之后的新消息。同一时间只跑一个整理任务（跨进程），拿不到锁就跳过。
   * @returns {Promise<{ ok: boolean, skipped?: string, added?: number, closed?: number, error?: string }>}
   */
  async runThread(threadId) {
    const locked = await withFileLock(this.runLock, () => this.#runThreadLocked(threadId), { waitMs: 0, staleMs: 10 * 60_000 })
    return locked.ok ? locked.value : { ok: true, skipped: '别的整理任务在跑' }
  }

  async #runThreadLocked(threadId) {
    const info = await this.data.threadInfo(threadId)
    if (!info) return { ok: true, skipped: '找不到这个对话' }
    const settings = await this.settings.load()
    const project = settings.projects[info.cwd]
    if (!project?.enabled) return { ok: true, skipped: '这个项目没开自动抽取' }
    return this.#ingestThread(info, settings, project)
  }

  /** 同一项目里别的对话：大约每 5 分钟整理一次。 */
  async crossScan() {
    const locked = await withFileLock(this.runLock, async () => {
      const settings = await this.settings.load()
      const summary = { ok: true, threads: 0, added: 0, closed: 0, errors: [] }
      for (const [cwd, project] of Object.entries(settings.projects)) {
        if (!project?.enabled) continue
        const threads = await this.data.listThreads(cwd)
        for (const thread of threads) {
          if (thread.updatedAtMs < settings.lastCross - 60_000 && settings.cursors[thread.id] !== undefined) continue
          const result = await this.#ingestThread({ ...thread, cwd }, await this.settings.load(), project)
          if (result.skipped) continue
          summary.threads += 1
          if (!result.ok) summary.errors.push(result.error)
          summary.added += result.added ?? 0
          summary.closed += result.closed ?? 0
        }
      }
      await this.settings.change(current => ({ ...current, lastCross: this.now() }))
      return summary
    }, { waitMs: 0, staleMs: 10 * 60_000 })
    return locked.ok ? locked.value : { ok: true, skipped: '别的整理任务在跑' }
  }

  async #ingestThread(info, settings, project) {
    const cursor = settings.cursors[info.id]
    // 打开开关之前就不活跃的旧对话不回头整理，只从现在往后看。
    if (cursor === undefined && info.updatedAtMs < (project.enabledAt ?? 0) - NEW_THREAD_WINDOW) {
      const { lastOrdinal } = await this.data.readMessages(info.id, Number.MAX_SAFE_INTEGER)
      await this.#saveCursor(info.id, lastOrdinal)
      return { ok: true, skipped: '旧对话' }
    }
    const { rows, lastOrdinal } = await this.data.readMessages(info.id, cursor ?? -1)
    if (rows.length === 0) {
      if (lastOrdinal !== cursor) await this.#saveCursor(info.id, lastOrdinal)
      return { ok: true, skipped: '没有新消息' }
    }

    const { picked, tags } = pickRecent(rows)
    if (picked.length === 0) {
      await this.#saveCursor(info.id, lastOrdinal)
      return { ok: true, skipped: '没有新消息' }
    }
    const current = await this.ledger.read()
    if (current.status === 'bad') return this.#record({ ok: false, error: `${this.ledger.path} 读不懂，先不整理` })
    const openItems = current.value.items.filter(item => item?.status === 'open' && (!item.project || item.project === info.cwd))
    const prompt = buildExtractPrompt({ picked, openItems, label: clip((info.title || '未命名对话').replace(/\s+/g, ' ').trim(), 24) })

    let text
    try {
      text = await this.model.run(prompt, { model: settings.model ?? (await this.model.defaultModel()), schema: EXTRACT_SCHEMA })
    } catch (error) {
      return this.#record({ ok: false, error: `调模型失败：${error instanceof Error ? error.message : String(error)}` })
    }
    const parsed = parseModelJson(text)
    if (!parsed) return this.#record({ ok: false, error: '模型输出不是 JSON' })

    const merged = await this.ledger.merge(parsed, { project: info.cwd, session: info.id, tags })
    if (!merged.ok) return this.#record({ ok: false, error: merged.error })
    if (merged.added.length > 0) await this.ledger.seedSeenState()
    await this.#saveCursor(info.id, lastOrdinal)
    return this.#record({ ok: true, added: merged.added.length, closed: merged.closed, thread: info.title })
  }

  async #saveCursor(threadId, ordinal) {
    await this.settings.change(current => ({ ...current, cursors: { ...current.cursors, [threadId]: ordinal } }))
  }

  async #record(result) {
    await this.settings.change(current => ({ ...current, lastRun: { at: this.now(), ...result } })).catch(() => {})
    return result
  }

  /** 起草转发：只给这份文件里没有 forward 的「要问」。 */
  async draftForward(id) {
    const current = await this.ledger.read()
    if (current.status === 'bad') return { ok: false, error: `${this.ledger.path} 读不懂` }
    const item = current.value.items.find(candidate => candidate?.id === id)
    if (!item) return { ok: false, error: '找不到这一条' }
    if (item.kind !== 'ask') return { ok: false, error: '只有「要问」能起草转发' }
    let text
    try {
      text = await this.model.run(buildDraftPrompt(item), { model: await this.modelName() })
    } catch (error) {
      return { ok: false, error: `调模型失败：${error instanceof Error ? error.message : String(error)}` }
    }
    const draft = clip(String(text ?? '').trim(), 3000)
    if (!draft) return { ok: false, error: '模型没有给出内容' }
    const saved = await this.ledger.setForward(id, draft)
    if (!saved.ok) return saved
    return { ok: true, forward: draft, message: `${id} 的转发文字已起草，发出前请核对` }
  }
}
