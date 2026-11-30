/**
 * Katheryne MCP server：工具 + 一个 MCP Apps 界面（ui://katheryne/panel.html）。
 * 支持 MCP Apps 的宿主在对话里显示交互式清单；不支持的宿主只用到工具的文字结果。
 */

import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server'
import { z } from 'zod'

import { formatNewNotice } from './core.js'
import { ExtractLedger, Extractor, extractPathOf } from './extract.js'
import { KatheryneHost, messageOf } from './host.js'
import { defaultStateDir, expandHome } from './io.js'
import { summarize } from './summary.js'
import PANEL_HTML from '../dist/panel.html'

export const PANEL_URI = 'ui://katheryne/panel.html'
const POLL_MS = 15_000
const CROSS_SCAN_MS = 5 * 60_000
export const EXTRACT_COST_NOTICE = '打开后会用模型读这个项目的对话，花少量额度'

const ACTIONS = ['done', 'dismiss', 'adopt', 'undo', 'ack', 'ackAll']

function textResult(text, structuredContent) {
  return structuredContent
    ? { content: [{ type: 'text', text }], structuredContent }
    : { content: [{ type: 'text', text }] }
}

function resultText(result) {
  if (!result.ok) {
    const parts = [`没办成：${result.error}`]
    if (result.copy && result.replyMessage) parts.push(`请把这段话转给${result.owner}：${result.replyMessage}`)
    return parts.join('\n')
  }
  const parts = [result.message].filter(Boolean)
  if (result.warning) parts.push(result.warning)
  if (result.reason && result.sent === false && result.event?.action === 'reply') parts.push(`（没能直接发过去：${result.reason}）`)
  return parts.join('\n')
}

/** 用 macOS 自带的 osascript 发系统通知；别的平台跳过。 */
export function notifyMac(title, body) {
  if (process.platform !== 'darwin') return Promise.resolve()
  const script = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`
  return new Promise(resolve => {
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 5_000 }, () => resolve())
  })
}

/** 复制到 macOS 剪贴板；界面里 navigator.clipboard 被拦时用。 */
export function copyMac(text) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'darwin') {
      reject(new Error('只在 macOS 上能从这里复制'))
      return
    }
    const child = execFile('/usr/bin/pbcopy', [], { timeout: 5_000 }, error => {
      if (error) reject(error)
      else resolve()
    })
    child.stdin.end(text)
  })
}

/**
 * @param {object} options
 * @param {string} options.hostId 'codex'
 * @param {string} options.hostName 界面上显示的宿主名
 * @param {string} options.version
 * @param {string|string[]} [options.ledgerPath]
 * @param {boolean} [options.notify] 有新事项时发 macOS 系统通知
 * @param {Record<string, unknown>} [options.toolMeta] 加到打开清单那个工具上的宿主专有 _meta
 * @param {Record<string, unknown>} [options.resourceUiMeta] 加到界面资源 _meta.ui 上的宿主专有字段
 * @param {string} [options.instructions] 宿主专有的补充说明
 * @param {ConstructorParameters<typeof KatheryneHost>[0]['sendToOwner']} [options.sendToOwner]
 * @param {{ data: object, model: object }} [options.extract] 自动抽取：读宿主对话、调模型（见 extract.js 的 Extractor）
 */
export function createKatheryne(options) {
  const stateDir = options.stateDir ?? defaultStateDir(options.hostId)
  const ledgerDir = options.ledgerDir ? expandHome(options.ledgerDir) : join(homedir(), '.katheryne')

  let extractLedger
  let extractor
  if (options.extract) {
    extractLedger = new ExtractLedger({
      path: extractPathOf(ledgerDir, options.hostId),
      owner: `${options.hostName} 自动抽取`,
      stateDir,
      clock: options.clock,
    })
    extractor = new Extractor({ stateDir, ledger: extractLedger, data: options.extract.data, model: options.extract.model, clock: options.clock })
  }

  const host = new KatheryneHost({
    stateDir,
    ledgerPath: options.ledgerPath,
    ledgerDir,
    mePath: options.mePath,
    clock: options.clock,
    sendToOwner: options.sendToOwner,
    extractLedger,
    draft: extractor ? id => extractor.draftForward(id) : undefined,
  })

  function panelPayload(extra = {}) {
    return { host: options.hostId, hostName: options.hostName, extractAvailable: Boolean(extractor), view: host.view, ...extra }
  }

  /** 抽取的开关和最近一次结果，给界面列项目用。 */
  async function extractStatus() {
    const settings = await extractor.settings.load()
    let projects = []
    let error
    try {
      projects = await extractor.data.listProjects()
    } catch (cause) {
      error = `读不到 ${options.hostName} 的对话记录：${messageOf(cause)}`
    }
    const enabled = new Set(Object.entries(settings.projects).filter(([, value]) => value?.enabled).map(([cwd]) => cwd))
    for (const cwd of enabled) if (!projects.some(project => project.cwd === cwd)) projects.unshift({ cwd, threads: 0, updatedAtMs: 0 })
    return {
      notice: EXTRACT_COST_NOTICE,
      ledgerPath: extractLedger.path,
      model: settings.model,
      defaultModel: await extractor.model.defaultModel(),
      lastRun: settings.lastRun,
      lastCross: settings.lastCross,
      error,
      projects: projects.map(project => ({ ...project, enabled: enabled.has(project.cwd) })),
    }
  }

  function buildServer(instructions) {
    const server = new McpServer(
      { name: 'katheryne', title: 'Katheryne', version: options.version },
      { instructions },
    )

    registerAppResource(
      server,
      'Katheryne 清单',
      PANEL_URI,
      {
        description: '需要你本人处理的事',
        _meta: { ui: { prefersBorder: true, permissions: { clipboardWrite: {} }, ...options.resourceUiMeta } },
      },
      async () => ({
        contents: [{
          uri: PANEL_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: PANEL_HTML,
          _meta: { ui: { prefersBorder: true, permissions: { clipboardWrite: {} }, ...options.resourceUiMeta } },
        }],
      }),
    )

    registerAppTool(
      server,
      'katheryne_show',
      {
        title: '打开 Katheryne 清单',
        description: '显示需要用户本人处理的事（要问 / 回复、要你定、到时点头），按记账文件分组。支持界面的宿主会显示可点的清单。用户说「看看清单」「有什么要我处理的」「Katheryne」时用。',
        inputSchema: {},
        annotations: { readOnlyHint: true },
        _meta: { ui: { resourceUri: PANEL_URI }, ...options.toolMeta },
      },
      async () => {
        await host.refresh()
        return textResult(summarize(host.view), panelPayload())
      },
    )

    registerAppTool(
      server,
      'katheryne_state',
      {
        title: '刷新 Katheryne 清单',
        description: '界面内部用：重读记账文件，返回最新视图。',
        inputSchema: {},
        annotations: { readOnlyHint: true },
        _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
      },
      async () => {
        await host.refresh()
        return textResult(host.view.band.text || '没有在等你处理的事', panelPayload())
      },
    )

    server.registerTool(
      'katheryne_act',
      {
        title: '处理一条 Katheryne 事项',
        description: [
          '对一条事项做动作。只在用户明确说了要这样做时调用。',
          'done=完成，dismiss=忽略，adopt=采纳建议（只对有建议的「要你定」），undo=撤销，ack=标为看过，ackAll=全部标为看过（不用 id）。',
          '别人的记账文件只会在旁边的 events 文件追加一行，由维护方同步；用户自己手动加的（source=me）和自动抽取的那份直接改文件。',
          '编号在多份清单里重复时要带 source（见 katheryne_show 结果里的 source=）。',
        ].join('\n'),
        inputSchema: {
          action: z.enum(ACTIONS),
          id: z.string().optional(),
          source: z.string().optional(),
        },
      },
      async ({ action, id, source }) => {
        if (action !== 'ackAll' && !id) return textResult('没办成：缺编号 id')
        const result = await host.action(source, id ?? '', action)
        return textResult(resultText(result), panelPayload({ result: { ...result, view: undefined } }))
      },
    )

    server.registerTool(
      'katheryne_add',
      {
        title: '手动加一条 Katheryne 事项',
        description: '把一件需要用户本人处理的事加进用户自己的清单 ~/.katheryne/me.json（组名「我加的」）。kind：ask=要问 / 回复，decide=要你定，later=到时点头。title 写一句话。',
        inputSchema: {
          kind: z.enum(['ask', 'decide', 'later']),
          title: z.string().min(1),
        },
      },
      async ({ kind, title }) => {
        const result = await host.addManual(kind, title)
        return textResult(resultText(result), panelPayload({ result: { ...result, view: undefined } }))
      },
    )

    server.registerTool(
      'katheryne_reply',
      {
        title: '回复 Katheryne 事项的维护方',
        description: '把用户对某一条的回复交给这份记账文件的维护方：先写进旁边的 events 文件（写进去就算送到，维护方下次同步会看到），能直接发给维护方的会话时再发一份。回复不改这一条的状态。手动加的和自动抽取的没有回复。text 是用户的原话。',
        inputSchema: {
          id: z.string(),
          text: z.string().min(1),
          source: z.string().optional(),
        },
      },
      async ({ id, text, source }) => {
        const result = await host.reply(source, id, text)
        return textResult(resultText(result), panelPayload({ result: { ...result, view: undefined } }))
      },
    )

    if (extractor) {
      server.registerTool(
        'katheryne_draft',
        {
          title: '起草转发文字',
          description: '给自动抽取出来、还没有转发原文的「要问」，用模型起草一段可以直接发给对方的消息，写进这一条的转发原文。会花少量额度；只在用户要求时调用。',
          inputSchema: { id: z.string(), source: z.string().optional() },
        },
        async ({ id, source }) => {
          const result = await host.draft(source ?? extractLedger.path, id)
          return textResult(result.ok ? `${result.message}\n${result.forward}` : `没办成：${result.error}`, panelPayload({ result: { ...result, view: undefined } }))
        },
      )

      registerAppTool(
        server,
        'katheryne_extract',
        {
          title: 'Katheryne 自动抽取',
          description: [
            `自动抽取：用模型读本机 ${options.hostName} 的对话，把要用户本人出面的事写进 ${extractLedger.path}。默认关闭，按项目（工作目录）逐个打开；${EXTRACT_COST_NOTICE}。`,
            'action：status=列出项目和开关；enable / disable=打开或关闭一个项目（cwd 必填）；model=换模型（model 留空恢复默认）；run=立刻整理一遍打开的项目。',
            '只在用户明确要求时打开项目，并告诉用户会花额度。',
          ].join('\n'),
          inputSchema: {
            action: z.enum(['status', 'enable', 'disable', 'model', 'run']),
            cwd: z.string().optional(),
            model: z.string().optional(),
          },
          _meta: { ui: { resourceUri: PANEL_URI, visibility: ['model', 'app'] } },
        },
        async ({ action, cwd, model }) => {
          try {
            let message = ''
            if (action === 'enable' || action === 'disable') {
              if (!cwd) return textResult('没办成：缺项目目录 cwd')
              await extractor.setProject(cwd, action === 'enable')
              message = action === 'enable' ? `已打开 ${cwd} 的自动抽取（${EXTRACT_COST_NOTICE}）` : `已关闭 ${cwd} 的自动抽取`
            } else if (action === 'model') {
              await extractor.setModel(model)
              message = model ? `自动抽取改用 ${model}` : '自动抽取恢复默认模型'
            } else if (action === 'run') {
              const result = await extractor.crossScan()
              await host.refresh()
              message = result.skipped
                ? `这次没整理：${result.skipped}`
                : `整理了 ${result.threads} 个对话，新增 ${result.added} 项，挪进已办完 ${result.closed} 项${result.errors.length ? `；出错：${result.errors[0]}` : ''}`
            }
            const status = await extractStatus()
            const text = message || [
              `自动抽取：${status.projects.filter(project => project.enabled).map(project => project.cwd).join('、') || '没有打开的项目'}`,
              `模型：${status.model ?? `${status.defaultModel}（默认）`}`,
            ].join('\n')
            return textResult(text, panelPayload({ extract: status, result: { ok: true, message } }))
          } catch (error) {
            return { ...textResult(`没办成：${messageOf(error)}`), isError: true }
          }
        },
      )
    }

    registerAppTool(
      server,
      'katheryne_copy',
      {
        title: '复制到剪贴板',
        description: '界面内部用：浏览器剪贴板不可用时，由本机复制。',
        inputSchema: { text: z.string() },
        _meta: { ui: { resourceUri: PANEL_URI, visibility: ['app'] } },
      },
      async ({ text }) => {
        try {
          await copyMac(text)
          return textResult('已复制')
        } catch (error) {
          return { ...textResult(`没复制成：${messageOf(error)}`), isError: true }
        }
      },
    )

    return server
  }

  async function poll() {
    try {
      await host.refresh()
      if (!options.notify) return
      const pending = await host.takeUnnotified()
      if (pending.length === 0) return
      await notifyMac('Katheryne', formatNewNotice(pending).replace(/^Katheryne /, ''))
    } catch {
      // 下一轮再试；读写错误会显示在清单里。
    }
  }

  /** 同一项目里别的对话：大约每 5 分钟整理一次。多个进程之间靠锁和 lastCross 只让一个去跑。 */
  async function crossScan() {
    if (!extractor) return
    try {
      const settings = await extractor.settings.load()
      if (!Object.values(settings.projects).some(project => project?.enabled)) return
      if (Date.now() - settings.lastCross < CROSS_SCAN_MS - 10_000) return
      await extractor.crossScan()
      await poll()
    } catch {
      // 下一轮再试；结果记在 lastRun 里，界面能看到。
    }
  }

  async function start() {
    await poll()
    const lines = [
      'Katheryne 管理「需要用户本人处理的事」：要问 / 回复、要你定、到时点头。',
      '用户问有什么要他处理、想看清单时，调 katheryne_show。用户说某件事办完了、要忽略、采纳建议时，调 katheryne_act。用户让你记一件只有他本人能做的事时，调 katheryne_add。',
      '不要替用户点完成：只在用户明确说了才调 katheryne_act。',
    ]
    if (host.view.band.visible) lines.push(`启动时的清单：${host.view.band.text}${host.view.band.newText ? `；${host.view.band.newText}` : ''}`)
    if (options.instructions) lines.push(options.instructions)
    const server = buildServer(lines.join('\n'))
    const timer = setInterval(() => { void poll() }, POLL_MS)
    timer.unref?.()
    if (extractor) {
      const scanTimer = setInterval(() => { void crossScan() }, 60_000)
      scanTimer.unref?.()
    }
    await server.connect(new StdioServerTransport())
    return server
  }

  return { host, extractor, buildServer, start, summarize }
}
