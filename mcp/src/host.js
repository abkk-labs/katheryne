/**
 * Katheryne 宿主层：Codex 版用。
 *
 * - 读多份记账文件（只读），按文件分组；
 * - 总是读 ~/.katheryne/me.json；这一份由界面代用户直接改；
 * - 别人的记账文件只往旁边的事件文件追加一行（完成、忽略、撤销、采纳建议、回复）；me.json 不写事件；
 * - 自动抽取的那份（extract-<宿主>.json）由插件自己维护：动作直接改文件，别的宿主写来的事件也应用回文件；
 * - 本地状态按宿主分目录存，不写进记账文件。
 *
 * 一个宿主可能同时开着好几个 server 进程（Codex 每个对话一个），
 * 所以状态每次都从磁盘重新读，不只在启动时读一次。
 */

import { join, basename, resolve } from 'node:path'
import { homedir } from 'node:os'

import {
  ME_GROUP_NAME,
  ME_OWNER,
  adoptText,
  classifyRead,
  computeView,
  manualAddItems,
  manualMarkItems,
  manualState,
  mergeSourceViews,
  normalizeState,
  parseLedger,
  planAction,
  pruneManualDone,
  replyText,
} from './core.js'
import {
  appendEventLine,
  discoverLedgers,
  isExtractFile,
  eventsPathOf,
  expandHome,
  loadStateFile,
  meFilePath,
  readJsonFile,
  readLedger,
  saveStateFile,
  statePathOf,
  writeJsonFile,
} from './io.js'

const ME_UNREADABLE = '~/.katheryne/me.json 现在读不懂，这次没改，免得覆盖掉已有的条目；稍后再试'
const NOTIFIED_KEEP = 2 * 24 * 60 * 60 * 1000
const REPLY_MAX = 2000

function ownerOf(source) {
  return source.owner || source.name || '记账对话'
}

export function messageOf(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 240 ? `${text.slice(0, 240)}…` : text
}

/**
 * 配置里的记账文件路径：字符串（可用换行、逗号或英文分号分隔多份）或字符串数组。
 * 空值、重复、me.json 自己都过滤掉。全空时返回 undefined，表示自动发现。
 */
export function normalizeLedgerPaths(raw, mePath) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\n,;]/)
      : []
  const paths = []
  const seen = new Set()
  for (const value of list) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed === '') continue
    const path = resolve(expandHome(trimmed))
    if (path === mePath || seen.has(path)) continue
    seen.add(path)
    paths.push(path)
  }
  return paths.length > 0 ? paths : undefined
}

function createLedgerSource(path, stateDir, self = false) {
  return {
    key: path,
    path,
    manual: false,
    self,
    statePath: statePathOf(path, stateDir),
    state: normalizeState(undefined),
    savedStateJson: '',
    lastGood: undefined,
    error: null,
    writing: false,
    missing: false,
    stateWarning: undefined,
    items: [],
    ignored: [],
    firstRun: false,
    owner: undefined,
    ownerSession: undefined,
    doc: undefined,
    updatedAt: undefined,
    stale: false,
    name: basename(path),
  }
}

function createMeSource(path) {
  return {
    key: 'me',
    path,
    manual: true,
    name: ME_GROUP_NAME,
    owner: ME_OWNER,
    ownerSession: undefined,
    doc: undefined,
    updatedAt: undefined,
    stale: false,
    error: null,
    writing: false,
    missing: false,
    stateWarning: undefined,
    items: [],
    ignored: [],
    firstRun: false,
  }
}

function sourceSummary(source) {
  return {
    key: source.key,
    path: source.path,
    name: source.name,
    owner: source.owner,
    ownerSession: source.ownerSession,
    doc: source.doc,
    updatedAt: source.updatedAt,
    stale: source.stale,
    error: source.error,
    writing: source.writing,
    missing: source.missing,
    stateWarning: source.stateWarning,
    manual: source.manual,
    items: source.items,
    ignored: source.ignored,
    firstRun: source.firstRun,
  }
}

export class KatheryneHost {
  /**
   * @param {object} options
   * @param {string} options.stateDir 本宿主的状态目录
   * @param {string|string[]} [options.ledgerPath] 不填就自动发现 ledgerDir 下的记账文件
   * @param {string} [options.ledgerDir] 默认 ~/.katheryne
   * @param {string} [options.mePath] 默认 ~/.katheryne/me.json
   * @param {() => number} [options.clock]
   * @param {(source: {owner?: string, ownerSession?: string}, message: string) => Promise<{sent: boolean, reason?: string}>} [options.sendToOwner]
   * @param {import('./extract.js').ExtractLedger} [options.extractLedger] 插件自己维护的抽取文件
   * @param {(id: string) => Promise<{ok: boolean, error?: string, message?: string}>} [options.draft] 起草转发
   */
  constructor(options) {
    this.stateDir = options.stateDir
    this.mePath = options.mePath ? resolve(expandHome(options.mePath)) : meFilePath()
    this.ledgerDir = options.ledgerDir ? resolve(expandHome(options.ledgerDir)) : join(homedir(), '.katheryne')
    this.configuredPaths = normalizeLedgerPaths(options.ledgerPath, this.mePath)
    this.now = typeof options.clock === 'function' ? options.clock : () => Date.now()
    this.sendToOwnerImpl = options.sendToOwner
    this.extractLedger = options.extractLedger
    this.extractPath = options.extractLedger ? resolve(options.extractLedger.path) : undefined
    this.draftImpl = options.draft
    this.ledgerSources = (this.configuredPaths ?? []).map(path => this.newSource(path))
    this.meSource = createMeSource(this.mePath)
    this.lock = Promise.resolve()
    this.view = mergeSourceViews([], { configured: true })
  }

  get sources() {
    return [...this.ledgerSources, this.meSource]
  }

  get autoDiscover() {
    return this.configuredPaths === undefined
  }

  newSource(path) {
    return createLedgerSource(path, this.stateDir, path === this.extractPath)
  }

  /** 串行执行，避免定时刷新和用户点击同时改状态。 */
  async runExclusive(operation) {
    const previous = this.lock
    let release
    this.lock = new Promise(done => { release = done })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  async loadState(source) {
    const raw = await loadStateFile(source.statePath)
    source.state = normalizeState(raw)
    source.savedStateJson = JSON.stringify(source.state)
  }

  async persistState(source) {
    const next = JSON.stringify(source.state)
    if (next === source.savedStateJson) return
    try {
      await saveStateFile(source.statePath, source.state)
      source.savedStateJson = next
      source.stateWarning = undefined
    } catch (error) {
      source.stateWarning = `本地状态没保存，重开可能又会看到这一条（${messageOf(error)}）`
    }
  }

  refresh() {
    return this.runExclusive(() => this.refreshNow())
  }

  async refreshNow() {
    const now = this.now()
    if (this.autoDiscover) await this.syncDiscovered()
    await this.syncExtractSource()
    for (const source of this.ledgerSources) {
      await this.refreshLedgerSource(source, now)
    }
    await this.refreshMeSource(now)

    const configured = this.ledgerSources.length > 0
    const view = mergeSourceViews(this.sources.map(sourceSummary), {
      configured,
      guidance: configured
        ? undefined
        : `还没有记账文件。让维护方把记账文件写到 ${this.ledgerDir}/<名字>.json，或者在配置里填路径；手动添加的事项照常显示`,
    })
    this.decorate(view)
    view.now = now
    this.view = view
    return view
  }

  /**
   * 按来源补上每条能做的事：别人的记账文件都能「回复」（spec 第 3 节），
   * 手动那份没有；抽取那份没有回复，「要问」没有转发原文时能「起草转发」（spec 第 8 节）。
   */
  decorate(view) {
    const selfKeys = new Set(this.ledgerSources.filter(source => source.self).map(source => source.key))
    const mark = item => {
      const self = selfKeys.has(item.sourceKey)
      item.selfMaintained = self
      item.canReply = !item.manual && !self
      item.canDraft = self && item.isOpen && item.kind === 'ask' && !item.forward && Boolean(this.draftImpl)
      // 插件自己维护的那份：办完的条目直接改了文件，撤销也直接改回来。
      item.canUndo = item.syncPending || ((item.manual || self) && item.status === 'done')
    }
    // 分组里的条目和 view.items 是同一批对象
    view.items.forEach(mark)
    for (const group of view.groups) group.selfMaintained = selfKeys.has(group.key)
  }

  /** 自己抽取的那份不靠自动发现（发现时跳过所有 extract-*.json），写出来以后照样显示。 */
  async syncExtractSource() {
    if (!this.extractPath || this.ledgerSources.some(source => source.path === this.extractPath)) return
    const read = await this.extractLedger.read()
    if (read.status !== 'missing') this.ledgerSources.push(this.newSource(this.extractPath))
  }

  /** 自动发现：新出现的加进来；已经认识的只要还在就保留（正在写也不丢）。 */
  async syncDiscovered() {
    let found
    try {
      found = await discoverLedgers(this.ledgerDir)
    } catch {
      return
    }
    const known = new Map(this.ledgerSources.map(source => [source.path, source]))
    const next = []
    for (const path of found) {
      next.push(known.get(path) ?? this.newSource(path))
      known.delete(path)
    }
    for (const source of known.values()) {
      // 自己抽取的那份另外加；别的宿主抽取的那份不看（以前发现过的也拿掉）
      if (!source.missing && (source.self || !isExtractFile(source.path))) next.push(source)
    }
    next.sort((a, b) => a.path.localeCompare(b.path))
    this.ledgerSources = next
  }

  async refreshLedgerSource(source, now) {
    await this.loadState(source)
    if (source.self) {
      const consumed = await this.extractLedger.consumeEvents().catch(error => ({ error: messageOf(error) }))
      source.stateWarning = consumed.error ? `别的宿主点的完成等还没应用：${consumed.error}` : undefined
    }

    const previous = source.lastGood
    let parsed
    let mtimeMs

    try {
      const read = await readLedger(source.path)
      mtimeMs = read.mtimeMs
      parsed = parseLedger(read.text)
      source.lastGood = parsed
      source.error = null
      source.writing = false
      source.missing = false
    } catch (error) {
      if (error?.code === 'ENOENT') {
        source.missing = true
        source.writing = false
        source.error = { kind: 'missing', message: `记账文件不存在：${source.path}` }
        parsed = previous
      } else if (error?.code !== undefined) {
        source.missing = false
        source.writing = false
        source.error = { kind: 'read', message: `记账文件读不了：${messageOf(error)}` }
        parsed = previous
      } else {
        // JSON 坏了：30 秒内刚改过当「正在写」，沿用上次内容；一直坏才报错。
        const mode = classifyRead({ now, mtimeMs, failed: true })
        source.missing = false
        if (mode.mode === 'writing') {
          source.writing = true
          source.error = null
        } else {
          source.writing = false
          source.error = { kind: 'parse', message: `记账文件读不了：${messageOf(error)}` }
        }
        parsed = previous
      }
    }

    if (!parsed) {
      source.items = []
      source.ignored = []
      source.firstRun = false
      source.owner = undefined
      source.ownerSession = undefined
      source.doc = undefined
      source.updatedAt = undefined
      source.stale = false
      source.name = basename(source.path)
      return
    }

    const computed = computeView({
      parsed,
      state: source.state,
      now,
      meta: {
        configured: true,
        ledgerPath: source.path,
        error: source.error,
        writing: source.writing,
        missing: source.missing,
      },
    })
    source.state = computed.state
    source.items = computed.view.items
    source.ignored = computed.view.ignored
    source.firstRun = computed.view.firstRun
    source.owner = parsed.owner
    source.ownerSession = parsed.ownerSession
    source.doc = parsed.doc
    source.updatedAt = parsed.updatedAt
    source.stale = computed.view.stale
    source.name = parsed.owner || basename(source.path)
    await this.persistState(source)
  }

  async refreshMeSource(now) {
    const source = this.meSource
    const me = await this.loadMe()

    // 文件在但读不懂：保留上次读到的条目并提示；下一次写操作直接失败，绝不当空清单覆盖。
    if (me.status === 'bad') {
      source.missing = false
      source.writing = false
      const reason = me.reason.replace(/^JSON 读不懂：/, '')
      source.error = { kind: 'parse', message: `~/.katheryne/me.json 现在读不懂：${reason}` }
      return
    }

    const parsed = parseLedger({ ...me.raw, items: Array.isArray(me.raw.items) ? me.raw.items : [] })
    const computed = computeView({
      parsed,
      state: manualState(parsed.items),
      now,
      meta: { configured: true },
    })
    source.items = computed.view.items
    source.ignored = computed.view.ignored
    source.firstRun = false
    source.name = ME_GROUP_NAME
    source.owner = ME_OWNER
    source.ownerSession = undefined
    source.doc = parsed.doc
    source.updatedAt = parsed.updatedAt
    source.stale = computed.view.stale
    source.error = null
    source.writing = false
    source.missing = me.status === 'missing'
    source.stateWarning = undefined
  }

  /** 读 me.json：missing（不存在，当空清单）/ ok / bad（在但读不懂）。 */
  async loadMe() {
    try {
      const read = await readJsonFile(this.mePath)
      if (!read.found) return { status: 'missing', raw: { items: [] } }
      const value = read.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { status: 'bad', reason: '顶层不是对象' }
      }
      return { status: 'ok', raw: { ...value, items: Array.isArray(value.items) ? value.items : [] } }
    } catch (error) {
      return { status: 'bad', reason: messageOf(error) }
    }
  }

  async writeMeRaw(raw, items, now) {
    const pruned = pruneManualDone(items, now)
    const { ownerSession: _ownerSession, ...rest } = raw
    await writeJsonFile(this.mePath, {
      ...rest,
      owner: ME_OWNER,
      updatedAt: new Date(now).toISOString(),
      items: pruned,
    })
  }

  /** 按来源 key 找；没带 key 时只在编号唯一时认定一份。 */
  findSource(sourceKey, id) {
    if (typeof sourceKey === 'string' && sourceKey !== '') {
      const source = this.sources.find(candidate => candidate.key === sourceKey)
      return source ? { source } : { error: '找不到这份清单' }
    }
    const matches = this.sources.filter(source => source.items.some(item => item.id === id))
    if (matches.length === 1) return { source: matches[0] }
    if (matches.length > 1) return { error: `编号 ${id} 在多份清单里都有，请带上 source` }
    return { error: '找不到这一条' }
  }

  /**
   * 完成 / 忽略 / 采纳建议 / 撤销 / 知道了（ack 单条、ackAll 全部）。
   * @param {string|undefined} sourceKey
   * @param {string} id
   * @param {'done'|'dismiss'|'adopt'|'undo'|'ack'|'ackAll'} action
   */
  async action(sourceKey, id, action) {
    return this.runExclusive(async () => {
      await this.refreshNow()

      if (action === 'ackAll') {
        for (const source of this.ledgerSources) {
          source.state = { ...source.state, fresh: {} }
          await this.persistState(source)
        }
        await this.refreshNow()
        return { ok: true, view: this.view, message: '已标为看过' }
      }

      const found = this.findSource(sourceKey, id)
      if (found.error) return { ok: false, error: found.error, view: this.view }
      const source = found.source

      if (source.manual) return this.manualAction(source, id, action)

      if (action === 'ack') {
        const plan = planAction({
          parsed: source.lastGood ?? { items: [], ignored: [] },
          state: source.state,
          now: this.now(),
          id,
          action,
        })
        source.state = plan.state
        await this.persistState(source)
        await this.refreshNow()
        return { ok: true, view: this.view }
      }

      if (source.self) return this.selfAction(source, id, action)

      if (!source.lastGood) {
        return { ok: false, error: source.error?.message ?? '记账文件还没读到', view: this.view }
      }

      const now = this.now()
      const plan = planAction({ parsed: source.lastGood, state: source.state, now, id, action })
      if (plan.error) return { ok: false, error: plan.error, view: this.view }

      if (plan.event) {
        try {
          await appendEventLine(eventsPathOf(source.path), plan.event)
        } catch (error) {
          return { ok: false, error: `没写进记账文件，请重试（${messageOf(error)}）`, view: this.view }
        }
      }

      let warning
      source.state = plan.state
      try {
        await saveStateFile(source.statePath, source.state)
        source.savedStateJson = JSON.stringify(source.state)
      } catch (error) {
        warning = `本地状态没保存，重开可能又会看到这一条（${messageOf(error)}）`
      }

      // 采纳建议：事件已经写了，维护方会读到；有 ownerSession 再直接发一份让它马上看到（spec 第 3 节）。
      const item = source.lastGood.items.find(candidate => candidate.id === id)
      let delivery
      if (action === 'adopt' && item && source.ownerSession) {
        delivery = await this.deliver(source, adoptText(item))
      }

      await this.refreshNow()

      const owner = ownerOf(source)
      let message = ''
      if (action === 'done') message = `${id} 已标记完成，等${owner}同步`
      else if (action === 'dismiss') message = `${id} 已忽略，等${owner}同步`
      else if (action === 'adopt') message = delivery?.sent ? `${id} 已按建议办完，已发给${owner}` : `${id} 已按建议办完，${owner}下次同步时会看到`
      else if (action === 'undo') message = `已撤销 ${id}`

      return { ok: true, view: this.view, event: plan.event, message, warning, ...delivery }
    })
  }

  /** 插件自己维护的抽取那份：直接改文件，不写事件（spec 第 8 节）。 */
  async selfAction(source, id, action) {
    const result = await this.extractLedger.mark(id, action)
    if (!result.ok) return { ok: false, error: result.error, view: this.view }
    await this.refreshNow()
    let message = ''
    if (action === 'done') message = `${id} 已完成`
    else if (action === 'dismiss') message = `${id} 已忽略`
    else if (action === 'adopt') message = `${id} 已按建议办完`
    else if (action === 'undo') message = `已撤销 ${id}`
    return { ok: true, view: this.view, message }
  }

  /** 起草转发：只给抽取那份里没有转发原文的「要问」。 */
  async draft(sourceKey, id) {
    return this.runExclusive(async () => {
      await this.refreshNow()
      const found = this.findSource(sourceKey, id)
      if (found.error) return { ok: false, error: found.error }
      if (!found.source.self || !this.draftImpl) return { ok: false, error: '只有自动抽取的「要问」能起草转发' }
      const result = await this.draftImpl(id)
      await this.refreshNow()
      return { ...result, view: this.view }
    })
  }

  async manualAction(source, id, action) {
    if (action === 'ack') return { ok: true, view: this.view }
    const now = this.now()
    const me = await this.loadMe()
    if (me.status === 'bad') {
      await this.refreshNow()
      return { ok: false, error: ME_UNREADABLE, view: this.view }
    }
    const plan = manualMarkItems(me.raw.items, id, action, now)
    if (plan.error) return { ok: false, error: plan.error, view: this.view }
    try {
      await this.writeMeRaw(me.raw, plan.items, now)
    } catch (error) {
      return { ok: false, error: `没写进 ~/.katheryne/me.json，请重试（${messageOf(error)}）`, view: this.view }
    }
    await this.refreshNow()
    let message = ''
    if (action === 'done') message = `${id} 已完成`
    else if (action === 'dismiss') message = `${id} 已忽略`
    else if (action === 'adopt') message = `${id} 已按建议办完`
    else if (action === 'undo') message = `已撤销 ${id}`
    return { ok: true, view: this.view, manual: true, message }
  }

  async addManual(kind, title) {
    return this.runExclusive(async () => {
      const now = this.now()
      const me = await this.loadMe()
      if (me.status === 'bad') {
        await this.refreshNow()
        return { ok: false, error: ME_UNREADABLE, view: this.view }
      }
      const plan = manualAddItems(me.raw.items, kind, title, now)
      if (plan.error) return { ok: false, error: plan.error, view: this.view }
      try {
        await this.writeMeRaw(me.raw, plan.items, now)
      } catch (error) {
        return { ok: false, error: `没写进 ~/.katheryne/me.json，请重试（${messageOf(error)}）`, view: this.view }
      }
      await this.refreshNow()
      return {
        ok: true,
        view: this.view,
        id: plan.item.id,
        message: `已添加 ${plan.item.id} 到「${ME_GROUP_NAME}」：${plan.item.title}`,
      }
    })
  }

  /**
   * 回复（spec 第 2、3 节）：先在事件文件追加一行 reply，写进去就算送到；
   * 有 ownerSession 再直接发一份。事件写失败时带回原文，由界面复制、输入框不清空。
   * 回复不改这一条的状态。
   */
  async reply(sourceKey, id, text) {
    return this.runExclusive(async () => {
      await this.refreshNow()
      const found = this.findSource(sourceKey, id)
      if (found.error) return { ok: false, error: found.error }
      const source = found.source
      if (source.manual) return { ok: false, error: '手动加的事没有回复' }
      if (source.self) return { ok: false, error: '自动抽取的事没有回复；「要问」可以起草转发' }
      const item = source.lastGood?.items.find(candidate => candidate.id === id)
      if (!item) return { ok: false, error: '找不到这一条' }
      const body = Array.from(typeof text === 'string' ? text.trim() : '').slice(0, REPLY_MAX).join('')
      if (!body) return { ok: false, error: '回复内容是空的' }

      const owner = ownerOf(source)
      const replyMessage = replyText(item, body)
      const event = { id, action: 'reply', at: new Date(this.now()).toISOString(), note: body }
      try {
        await appendEventLine(eventsPathOf(source.path), event)
      } catch (error) {
        return {
          ok: false,
          copy: true,
          replyMessage,
          owner,
          error: `没写进记账文件，已复制，去${owner}那里粘贴（${messageOf(error)}）`,
        }
      }

      const delivery = source.ownerSession ? await this.deliver(source, replyMessage) : { sent: false }
      return {
        ok: true,
        event,
        owner,
        sent: delivery.sent === true,
        reason: delivery.reason,
        message: delivery.sent ? `已发给${owner}` : `已记下，${owner}下次同步时会看到`,
      }
    })
  }

  /** 直接发给维护方的会话。发不出去不用复制：事件已经写了（spec 第 3 节）。 */
  async deliver(source, message) {
    if (!this.sendToOwnerImpl) return { sent: false, reason: '这个宿主不能给别的会话发消息' }
    try {
      return await this.sendToOwnerImpl(source, message)
    } catch (error) {
      return { sent: false, reason: messageOf(error) }
    }
  }

  /**
   * 取出还没发过系统通知的新事项，并记下来。
   * 记录放在宿主状态目录，多个 server 进程之间共用，同一条只通知一次。
   */
  async takeUnnotified(channel = 'notified') {
    const fresh = this.view.items.filter(item => item.isNew && !item.manual)
    if (fresh.length === 0) return []
    const path = join(this.stateDir, `${channel}.json`)
    const now = this.now()
    const raw = (await loadStateFile(path)) ?? {}
    const record = {}
    for (const [uid, at] of Object.entries(raw)) {
      if (typeof at === 'number' && now - at < NOTIFIED_KEEP) record[uid] = at
    }
    const pending = fresh.filter(item => record[item.uid] === undefined)
    if (pending.length === 0) return []
    for (const item of pending) record[item.uid] = now
    await saveStateFile(path, record)
    return pending
  }
}
