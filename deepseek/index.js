/**
 * Katheryne · DeepSeek Harness 版（Host 半）
 *
 * 职责：
 * - 每 15 秒读一次记账文件（只读）；
 * - 通过 /api/katheryne 给网页界面提供视图和动作；
 * - 动作只往 <记账文件名>-events.jsonl 追加一行；
 * - 回复/采纳建议时，尽量把消息发给记账文件里写的 ownerSession。
 *
 * 适配：dsh 0.2.2-rc.5（Cordis 4.1.0）。
 */

import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import {
  adoptText,
  classifyRead,
  computeView,
  emptyState,
  emptyView,
  normalizeState,
  parseLedger,
  planAction,
  replyText,
} from './src/core.js'
import {
  appendEventLine,
  eventsPathOf,
  expandHome,
  loadStateFile,
  readLedger,
  saveStateFile,
  statePathOf,
} from './src/io.js'

export const name = 'katheryne'

const UNCONFIGURED_GUIDANCE = '先在插件配置里填记账文件路径'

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

export class KatheryneHost {
  constructor(ctx, config) {
    this.ctx = ctx
    this.ledgerPath = config.ledgerPath
    this.pollMs = config.pollMs
    this.statePath = this.ledgerPath ? statePathOf(this.ledgerPath) : ''
    this.state = emptyState()
    this.stateLoaded = false
    this.savedStateJson = JSON.stringify(this.state)
    this.lastGood = undefined
    this.lastGoodMtimeMs = undefined
    this.lastRefreshAt = 0
    this.error = null
    this.writing = false
    this.missing = false
    this.stateSaveError = undefined
    this.view = emptyView({
      configured: Boolean(this.ledgerPath),
      ledgerPath: this.ledgerPath,
      guidance: this.ledgerPath ? undefined : UNCONFIGURED_GUIDANCE,
    })
    this.lock = Promise.resolve()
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

  async ensureState() {
    if (this.stateLoaded) return
    this.stateLoaded = true
    const raw = this.statePath ? await loadStateFile(this.statePath) : undefined
    this.state = normalizeState(raw)
    this.savedStateJson = JSON.stringify(this.state)
  }

  async persistState() {
    if (!this.statePath) return
    const next = JSON.stringify(this.state)
    if (next === this.savedStateJson) return
    try {
      await saveStateFile(this.statePath, this.state)
      this.savedStateJson = next
      this.stateSaveError = undefined
    } catch (error) {
      this.stateSaveError = messageOf(error)
      if (this.view) this.view.stateWarning = '本地状态没保存，重开页面可能又会看到这一条'
    }
  }

  /** 每 15 秒（以及每个 /state 请求）走一次。 */
  refresh() {
    return this.runExclusive(() => this.refreshNow())
  }

  async refreshNow() {
    const now = Date.now()
    this.lastRefreshAt = now

    if (!this.ledgerPath) {
      this.view = emptyView({
        configured: false,
        guidance: UNCONFIGURED_GUIDANCE,
      })
      this.view.now = now
      return
    }

    await this.ensureState()

    const previous = this.lastGood
    let parsed
    let mtimeMs

    try {
      const read = await readLedger(this.ledgerPath)
      mtimeMs = read.mtimeMs
      parsed = parseLedger(read.text)
      this.lastGood = parsed
      this.lastGoodMtimeMs = mtimeMs
      this.error = null
      this.writing = false
      this.missing = false
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.missing = true
        this.writing = false
        this.error = { kind: 'missing', message: `记账文件不存在：${this.ledgerPath}` }
        parsed = previous
      } else if (error?.code !== undefined) {
        this.missing = false
        this.writing = false
        this.error = { kind: 'read', message: `记账文件读不了：${messageOf(error)}` }
        parsed = previous
      } else {
        // JSON 坏了：30 秒内刚改过当「正在写」，沿用上次内容；一直坏才报错。
        const mode = classifyRead({
          now,
          mtimeMs,
          failed: true,
          hasLastGood: previous !== undefined,
        })
        this.missing = false
        if (mode.mode === 'writing') {
          this.writing = true
          this.error = null
        } else {
          this.writing = false
          this.error = { kind: 'parse', message: `记账文件读不了：${messageOf(error)}` }
        }
        parsed = previous
      }
    }

    if (!parsed) {
      this.view = emptyView({
        configured: true,
        ledgerPath: this.ledgerPath,
        error: this.error,
        writing: this.writing,
        missing: this.missing,
      })
      this.view.now = now
      return
    }

    const computed = computeView({
      parsed,
      state: this.state,
      now,
      meta: {
        configured: true,
        ledgerPath: this.ledgerPath,
        error: this.error,
        writing: this.writing,
        missing: this.missing,
      },
    })
    this.state = computed.state
    this.view = computed.view
    await this.persistState()
    if (this.stateSaveError && this.view) {
      this.view.stateWarning = '本地状态没保存，重开页面可能又会看到这一条'
    }
  }

  async action(id, action, signal) {
    return this.runExclusive(async () => {
      if (!this.ledgerPath) {
        return { ok: false, error: '还没有配置记账文件，先在插件配置里填 ledgerPath', view: this.view }
      }
      await this.refreshNow()
      if (!this.lastGood) {
        return { ok: false, error: this.error?.message ?? '记账文件还没读到', view: this.view }
      }

      const plan = planAction({
        parsed: this.lastGood,
        state: this.state,
        now: Date.now(),
        id,
        action,
      })
      if (plan.error) return { ok: false, error: plan.error, view: this.view }

      if (plan.event) {
        try {
          await appendEventLine(eventsPathOf(this.ledgerPath), plan.event)
        } catch (error) {
          return {
            ok: false,
            error: `没写进记账文件，请重试（${messageOf(error)}）`,
            view: this.view,
          }
        }
      }

      let warning
      this.state = plan.state
      try {
        await saveStateFile(this.statePath, this.state)
        this.savedStateJson = JSON.stringify(this.state)
      } catch (error) {
        warning = '本地状态没保存，重开页面可能又会看到这一条'
        this.stateSaveError = messageOf(error)
      }

      const item = this.lastGood.items.find(candidate => candidate.id === id)
      let sent
      let sendError
      let replyMessage
      if (action === 'adopt' && item) {
        replyMessage = adoptText(item)
        if (this.lastGood.ownerSession) {
          const result = await this.sendToOwner(replyMessage, signal)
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

      return { ok: true, view: this.view, event: plan.event, message, warning, sent, sendError, replyMessage }
    })
  }

  async reply(id, text, signal) {
    return this.runExclusive(async () => {
      if (!this.ledgerPath) {
        return { ok: false, error: '还没有配置记账文件，先在插件配置里填 ledgerPath' }
      }
      await this.refreshNow()
      const item = this.lastGood?.items.find(candidate => candidate.id === id)
      if (!item) return { ok: false, error: '找不到这一条' }
      const body = typeof text === 'string' ? text.trim() : ''
      if (!body) return { ok: false, error: '回复内容是空的' }
      const message = replyText(item, body)
      const result = await this.sendToOwner(message, signal)
      return { ok: true, message, owner: this.lastGood?.owner, ...result }
    })
  }

  async sendToOwner(message, signal) {
    const ownerSession = this.lastGood?.ownerSession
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
        if (Date.now() - this.lastRefreshAt > 5_000) await this.refresh()
        return json({ ok: true, view: this.view })
      }
      if (op === 'action') {
        return json(await this.action(body.id, body.action, request.signal))
      }
      if (op === 'reply') {
        return json(await this.reply(body.id, body.text, request.signal))
      }
      return json({ ok: false, error: '不认识的操作', view: this.view }, 400)
    } catch (error) {
      return json({ ok: false, error: messageOf(error), view: this.view }, 500)
    }
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ ledgerPath?: string, pollMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const rawPath = typeof config.ledgerPath === 'string' ? config.ledgerPath.trim() : ''
  const ledgerPath = rawPath ? resolve(expandHome(rawPath)) : ''
  const poll = Number(config.pollMs)
  const pollMs = Number.isFinite(poll) ? Math.max(1_000, poll) : 15_000

  const host = new KatheryneHost(ctx, { ledgerPath, pollMs })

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

