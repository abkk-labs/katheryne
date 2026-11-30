/**
 * Katheryne MCP server：工具 + 一个 MCP Apps 界面（ui://katheryne/panel.html）。
 * 支持 MCP Apps 的宿主在对话里显示交互式清单；不支持的宿主只用到工具的文字结果。
 */

import { execFile } from 'node:child_process'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server'
import { z } from 'zod'

import { formatNewNotice } from './core.js'
import { KatheryneHost, messageOf } from './host.js'
import { defaultStateDir } from './io.js'
import { summarize } from './summary.js'
import PANEL_HTML from '../dist/panel.html'

export const PANEL_URI = 'ui://katheryne/panel.html'
const POLL_MS = 15_000

const ACTIONS = ['done', 'dismiss', 'adopt', 'undo', 'ack', 'ackAll']

function textResult(text, structuredContent) {
  return structuredContent
    ? { content: [{ type: 'text', text }], structuredContent }
    : { content: [{ type: 'text', text }] }
}

function resultText(result) {
  if (!result.ok) return `没办成：${result.error}`
  const parts = [result.message].filter(Boolean)
  if (result.warning) parts.push(result.warning)
  if (result.replyMessage !== undefined) {
    parts.push(result.sent
      ? `已发给${result.owner}：${result.replyMessage}`
      : `没能直接发给${result.owner}（${result.reason}）。请把这段话转给对方：${result.replyMessage}`)
  }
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
 * @param {string} options.hostId 'claude-desktop' / 'codex'
 * @param {string} options.hostName 界面上显示的宿主名
 * @param {string} options.version
 * @param {string|string[]} [options.ledgerPath]
 * @param {boolean} [options.notify] 有新事项时发 macOS 系统通知
 * @param {Record<string, unknown>} [options.toolMeta] 加到打开清单那个工具上的宿主专有 _meta
 * @param {Record<string, unknown>} [options.resourceUiMeta] 加到界面资源 _meta.ui 上的宿主专有字段
 * @param {string} [options.instructions] 宿主专有的补充说明
 * @param {ConstructorParameters<typeof KatheryneHost>[0]['sendToOwner']} [options.sendToOwner]
 */
export function createKatheryne(options) {
  const host = new KatheryneHost({
    stateDir: options.stateDir ?? defaultStateDir(options.hostId),
    ledgerPath: options.ledgerPath,
    ledgerDir: options.ledgerDir,
    mePath: options.mePath,
    clock: options.clock,
    sendToOwner: options.sendToOwner,
  })

  function panelPayload(extra = {}) {
    return { host: options.hostId, hostName: options.hostName, view: host.view, ...extra }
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
          'done=完成，dismiss=忽略，adopt=采纳建议（只对有建议的「要你定」），undo=撤销本界面做的完成/忽略，ack=标为看过，ackAll=全部标为看过（不用 id）。',
          '别人的记账文件只会在旁边的 events 文件追加一行，由维护方同步；用户自己手动加的（source=me）直接改 me.json。',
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
        description: '把用户对某一条的回复发给这份记账文件的维护方。宿主能发就直接发；发不出去会返回原文，请交给用户转发。手动加的事没有回复。',
        inputSchema: {
          id: z.string(),
          text: z.string().min(1),
          source: z.string().optional(),
        },
      },
      async ({ id, text, source }) => {
        const result = await host.reply(source, id, text)
        return textResult(resultText(result), panelPayload({ result }))
      },
    )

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
    await server.connect(new StdioServerTransport())
    return server
  }

  return { host, buildServer, start, summarize }
}
