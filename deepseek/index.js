/**
 * Katheryne · DeepSeek Harness 版（Host 半）
 *
 * 职责：
 * - 读多份记账文件（只读），按文件分组；
 * - 总是读 ~/.katheryne/me.json；这一份由界面代用户直接改；
 * - 通过 /api/katheryne 给网页界面提供视图和动作；
 * - 别人的记账文件只往旁边的事件文件追加一行；me.json 不写事件。
 *
 * 适配：dsh 0.2.2-rc.5（Cordis 4.1.0）。
 */

import { randomUUID } from 'node:crypto'
import { basename, resolve } from 'node:path'

import {
  ME_GROUP_NAME,
  ME_OWNER,
  adoptText,
  classifyRead,
  computeView,
  emptyState,
  manualAddItems,
  manualMarkItems,
  manualState,
  mergeSourceViews,
  normalizeState,
  parseLedger,
  planAction,
  pruneManualDone,
  replyText,
} from './src/core.js'
import {
  appendEventLine,
  eventsPathOf,
  expandHome,
  loadStateFile,
  meFilePath,
  readJsonFile,
  readLedger,
  saveStateFile,
  statePathOf,
  writeJsonFile,
} from './src/io.js'

export const name = 'katheryne'

const UNCONFIGURED_GUIDANCE = '先在插件配置里填记账文件路径'
const ME_UNREADABLE = '~/.katheryne/me.json 现在读不懂，这次没改，免得覆盖掉已有的条目；稍后再试'

function messageOf(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 240 ? `${text.slice(0, 240)}…` : text
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/** 单个字符串或字符串数组都行；空值/重复/me.json 自己那一份都过滤掉。 */
export function normalizeLedgerPaths(raw, mePath) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  const paths = []
  const seen = new Set()
  for (const value of list) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed === '') continue
    const path = resolve(expandHome(trimmed))
    if (path === mePath) continue
    if (seen.has(path)) continue
    seen.add(path)
    paths.push(path)
  }
  return paths
}

function createLedgerSource(path) {
  const state = emptyState()
  return {
    key: path,
    path,
    manual: false,
    statePath: statePathOf(path),
    stateLoaded: false,
    state,
    savedStateJson: JSON.stringify(state),
    lastGood: undefined,
    lastGoodMtimeMs: undefined,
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
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.mePath = config.mePath ? resolve(expandHome(config.mePath)) : meFilePath()
    this.ledgerPaths = normalizeLedgerPaths(config.ledgerPath, this.mePath)
    this.pollMs = config.pollMs
    this.now = typeof config.clock === 'function' ? config.clock : () => Date.now()
    this.ledgerSources = this.ledgerPaths.map(path => createLedgerSource(path))
    this.meSource = createMeSource(this.mePath)
    this.sources = [...this.ledgerSources, this.meSource]
    this.lastRefreshAt = 0
    this.lock = Promise.resolve()
    this.view = mergeSourceViews([], {
      configured: this.ledgerPaths.length > 0,
      guidance: this.ledgerPaths.length > 0 ? undefined : UNCONFIGURED_GUIDANCE,
    })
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

  async ensureState(source) {
    if (source.stateLoaded) return
    source.stateLoaded = true
    const raw = await loadStateFile(source.statePath)
    source.state = normalizeState(raw)
    source.savedStateJson = JSON.stringify(source.state)
  }

  async persistState(source) {
    if (!source.statePath) return
    const next = JSON.stringify(source.state)
    if (next === source.savedStateJson) return
    try {
      await saveStateFile(source.statePath, source.state)
      source.savedStateJson = next
      source.stateWarning = undefined
    } catch (error) {
      source.stateWarning = '本地状态没保存，重开页面可能又会看到这一条'
      void messageOf(error)
    }
  }

  /** 每 15 秒（以及每个 /state 请求）走一次。 */
  refresh() {
    return this.runExclusive(() => this.refreshNow())
  }

  async refreshNow() {
    const now = this.now()
    this.lastRefreshAt = now

    for (const source of this.ledgerSources) {
      await this.refreshLedgerSource(source, now)
    }
    await this.refreshMeSource(now)

    const view = mergeSourceViews(this.sources.map(sourceSummary), {
      configured: this.ledgerPaths.length > 0,
      guidance: this.ledgerPaths.length > 0 ? undefined : UNCONFIGURED_GUIDANCE,
    })
    view.now = now
    this.view = view
  }

  async refreshLedgerSource(source, now) {
    await this.ensureState(source)

    const previous = source.lastGood
    let parsed
    let mtimeMs

    try {
      const read = await readLedger(source.path)
      mtimeMs = read.mtimeMs
      parsed = parseLedger(read.text)
      source.lastGood = parsed
      source.lastGoodMtimeMs = mtimeMs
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

    // 文件在但读不懂：保留上次读到的条目，并让面板显示「有问题」；
    // 下一次写操作会直接失败，绝不把它当空清单覆盖。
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

  /**
   * 读 me.json，并区分三种情况：
   * - missing：文件不存在，当空清单；
   * - ok：读到了合法对象；
   * - bad：文件在但读不懂（读失败、坏 JSON、顶层不是对象）。
   */
  async loadMe() {
    try {
      const read = await readJsonFile(this.mePath)
      if (!read.found) return { status: 'missing', raw: { items: [] } }
      const value = read.value
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { status: 'bad', reason: '顶层不是对象' }
      }
      return {
        status: 'ok',
        raw: { ...value, items: Array.isArray(value.items) ? value.items : [] },
      }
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

  /** 按来源 key 找；没带 key 时只在编号唯一时猜一份。 */
  findSource(sourceKey, id) {
    if (typeof sourceKey === 'string' && sourceKey !== '') {
      const source = this.sources.find(candidate => candidate.key === sourceKey)
      return source ? { source } : { error: '找不到这份清单' }
    }
    const matches = this.sources.filter(source => source.items.some(item => item.id === id))
    if (matches.length === 1) return { source: matches[0] }
    if (matches.length > 1) return { error: '编号在多份清单里重复，请从界面上带来源再试' }
    return { error: '找不到这一条' }
  }

  async action(sourceKey, id, action, signal) {
    return this.runExclusive(async () => {
      await this.refreshNow()

      if (action === 'ackAll') {
        for (const source of this.ledgerSources) {
          source.state = { ...source.state, fresh: {} }
          await this.persistState(source)
        }
        await this.refreshNow()
        return { ok: true, view: this.view }
      }

      const found = this.findSource(sourceKey, id)
      if (found.error) return { ok: false, error: found.error, view: this.view }
      const source = found.source

      if (source.manual) {
        return this.manualAction(source, id, action)
      }

      if (action === 'ack') {
        const plan = planAction({
          parsed: source.lastGood ?? { items: [], ignored: [] },
          state: source.state,
          now: this.now(),
          id,
          action,
        })
        if (plan.error) return { ok: false, error: plan.error, view: this.view }
        source.state = plan.state
        await this.persistState(source)
        await this.refreshNow()
        return { ok: true, view: this.view }
      }

      if (!source.lastGood) {
        return { ok: false, error: source.error?.message ?? '记账文件还没读到', view: this.view }
      }

      const now = this.now()
      const plan = planAction({
        parsed: source.lastGood,
        state: source.state,
        now,
        id,
        action,
      })
      if (plan.error) return { ok: false, error: plan.error, view: this.view }

      if (plan.event) {
        try {
          await appendEventLine(eventsPathOf(source.path), plan.event)
        } catch (error) {
          return {
            ok: false,
            error: `没写进记账文件，请重试（${messageOf(error)}）`,
            view: this.view,
          }
        }
      }

      let warning
      source.state = plan.state
      try {
        await saveStateFile(source.statePath, source.state)
        source.savedStateJson = JSON.stringify(source.state)
      } catch (error) {
        warning = '本地状态没保存，重开页面可能又会看到这一条'
        source.stateWarning = messageOf(error)
      }

      const item = source.lastGood.items.find(candidate => candidate.id === id)
      let sent
      let sendError
      let replyMessage
      if (action === 'adopt' && item) {
        replyMessage = adoptText(item)
        if (source.ownerSession) {
          const result = await this.sendToOwner(source, replyMessage, signal)
          sent = result.sent
          sendError = result.reason
        } else {
          sent = false
          sendError = '记账文件里没写 ownerSession'
        }
      }

      await this.refreshNow()
      if (warning) this.view.stateWarning = warning

      let message = ''
      if (action === 'done') message = `${id} 已标记完成，记账对话下次同步`
      else if (action === 'dismiss') message = `${id} 已忽略，记账对话下次同步`
      else if (action === 'adopt') message = `${id} 已按建议办完`
      else if (action === 'undo') message = `已撤销 ${id}`

      return {
        ok: true,
        view: this.view,
        event: plan.event,
        message,
        warning,
        sent,
        sendError,
        replyMessage,
        owner: source.owner,
      }
    })
  }

  async manualAction(source, id, action) {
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
      return {
        ok: false,
        error: `没写进 ~/.katheryne/me.json，请重试（${messageOf(error)}）`,
        view: this.view,
      }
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
        return {
          ok: false,
          error: `没写进 ~/.katheryne/me.json，请重试（${messageOf(error)}）`,
          view: this.view,
        }
      }
      await this.refreshNow()
      return {
        ok: true,
        view: this.view,
        id: plan.item.id,
        title: plan.item.title,
        message: `已添加 ${plan.item.id} 到「${ME_GROUP_NAME}」：${plan.item.title}`,
      }
    })
  }

  async reply(sourceKey, id, text, signal) {
    return this.runExclusive(async () => {
      await this.refreshNow()
      const found = this.findSource(sourceKey, id)
      if (found.error) return { ok: false, error: found.error }
      const source = found.source
      if (source.manual) return { ok: false, error: '手动加的事没有回复' }
      const item = source.lastGood?.items.find(candidate => candidate.id === id)
      if (!item) return { ok: false, error: '找不到这一条' }
      const body = typeof text === 'string' ? text.trim() : ''
      if (!body) return { ok: false, error: '回复内容是空的' }
      const message = replyText(item, body)
      const result = await this.sendToOwner(source, message, signal)
      return { ok: true, message, owner: source.owner, sourceName: source.name, ...result }
    })
  }

  async sendToOwner(source, message, signal) {
    const ownerSession = source.ownerSession
    if (!ownerSession) return { sent: false, reason: '记账文件里没写 ownerSession' }
    const controller = this.ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      return { sent: false, reason: 'dsh 没有提供 sessionController' }
    }
    try {
      await controller.prompt(
        {
          requestId: randomUUID(),
          sessionId: ownerSession,
          mode: 'queue',
          content: [{ type: 'text', text: message }],
        },
        signal ?? new AbortController().signal,
      )
      return { sent: true }
    } catch (error) {
      return { sent: false, reason: messageOf(error) }
    }
  }

  async handleHttp(request) {
    try {
      let body = {}
      if (request.method !== 'GET') {
        const text = await request.text()
        if (text.length > 1_000_000) return json({ ok: false, error: '请求太大' }, 413)
        if (text.trim() !== '') body = JSON.parse(text)
      }
      const op = typeof body.op === 'string' ? body.op : 'state'

      if (op === 'state') {
        if (this.now() - this.lastRefreshAt > 5_000) await this.refresh()
        return json({ ok: true, view: this.view })
      }
      if (op === 'action') {
        return json(await this.action(body.source, body.id, body.action, request.signal))
      }
      if (op === 'add') {
        return json(await this.addManual(body.kind, body.title))
      }
      if (op === 'reply') {
        return json(await this.reply(body.source, body.id, body.text, request.signal))
      }
      return json({ ok: false, error: '不认识的操作', view: this.view }, 400)
    } catch (error) {
      return json({ ok: false, error: messageOf(error), view: this.view }, 500)
    }
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ ledgerPath?: string | string[], pollMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const poll = Number(config.pollMs)
  const pollMs = Number.isFinite(poll) ? Math.max(1_000, poll) : 15_000

  const host = new KatheryneHost(ctx, {
    ledgerPath: config.ledgerPath,
    pollMs,
    clock: () => Date.now(),
  })

  ctx.effect(() => {
    void host.refresh()
    return () => {}
  }, 'katheryne: initial refresh')

  // The timer service must be injected before reading ctx.interval; Cordis
  // throws "cannot get property timer without inject" otherwise.
  ctx.inject(['timer'], (timerCtx) => {
    timerCtx.effect(
      () => timerCtx.interval(() => { void host.refresh() }, pollMs),
      'katheryne: ledger poll',
    )
  })

  ctx.inject(['connection'], (connectionCtx) => {
    connectionCtx.effect(() => {
      const dispose = connectionCtx.connection.fetch.register({
        path: '/api/katheryne',
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: request => host.handleHttp(request),
      })
      return () => { void dispose() }
    }, 'katheryne: /api/katheryne')
  })
}
