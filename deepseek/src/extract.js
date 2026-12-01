/**
 * 自动抽取的纯规则：把本机 dsh 会话的表面消息整理成一段给模型的输入，
 * 再把模型输出合并进 ~/.katheryne/extract-dsh.json。
 *
 * 这里不碰文件、不碰网络、不碰模型；Host 负责读会话、调用模型、写文件。
 * 规则正本：spec/README.md 第 8 节。
 */

import { KINDS, clip, isHttpUrl, nextManualId } from './core.js'

export const EXTRACT_OWNER = 'DeepSeek Harness 自动抽取'
export const EXTRACT_GROUP_NAME = EXTRACT_OWNER
export const EXTRACT_PROJECT_LIMIT = 16000

/** 自动抽取的提示词；参考 claude-code/hooks/register.tsx 的 SYSTEM，字段按 spec 第 8 节收紧。 */
export const EXTRACT_SYSTEM = `你是一个"待办整理员"，替用户维护一份待办清单。你会看到一段用户与 AI 助手的对话片段，以及清单里现有的未完成事项。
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
- msg：来源消息编号（如 "m12"）。

只输出 JSON，不要任何其他文字：
{"items":[{"kind":"ask","title":"","who":"","background":"","expect":"","forward":"","links":[],"msg":"m2"},{"kind":"decide","title":"","background":"","options":"","suggestion":"","links":[],"msg":"m4"},{"kind":"later","title":"","background":"","when":"","why":"","links":[],"msg":"m5"}],"resolved":[{"id":"D-3","note":"你选了按建议处理"}]}
没有任何变化时输出 {"items":[],"resolved":[]}`

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * 从一个会话的 surface 事件里取最近的一段对话。
 * @param {Array<object>} events
 * @param {{ maxChars?: number }} [options]
 * @returns {{ rows: {tag: string, role: '用户'|'AI', text: string, seq: number}[], lastSeq?: number, lastAssistantSeq?: number }}
 */
export function rowsFromSurface(events, options = {}) {
  const maxChars = options.maxChars ?? EXTRACT_PROJECT_LIMIT
  const rows = []
  let budget = maxChars
  let lastSeq
  let lastAssistantSeq

  const list = Array.isArray(events) ? events : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index]
    if (!event || typeof event !== 'object') continue
    const seq = typeof event.seq === 'number' ? event.seq : undefined
    if (seq !== undefined) lastSeq = lastSeq === undefined ? seq : Math.max(lastSeq, seq)
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue

    const message = event.type === 'assistant/message' ? event.data?.message : event.data
    if (!message || typeof message !== 'object') continue
    // 系统注入的内容（命令回显、提醒）不算对话。
    const text = textOfContent(message.content)
    if (!text || text.startsWith('<')) continue
    if (event.type === 'assistant/message' && seq !== undefined) {
      lastAssistantSeq = lastAssistantSeq === undefined ? seq : Math.max(lastAssistantSeq, seq)
    }
    const clipped = clip(text, 3000)
    if (clipped.length > budget) break
    budget -= clipped.length
    rows.unshift({
      tag: `m${seq ?? rows.length + 1}`,
      role: event.type === 'assistant/message' ? 'AI' : '用户',
      text: clipped,
      seq: seq ?? 0,
    })
  }

  return { rows, lastSeq, lastAssistantSeq }
}

/** 给模型的完整提示词：现有未完成事项 + 最近对话。 */
export function formatExtractPrompt(openItems, rows, sessionLabel) {
  const openText = openItems.length === 0
    ? '（无）'
    : openItems.map(item => {
      const parts = [`${item.id} ${item.title}`]
      if (item.who) parts.push(`找谁：${item.who}`)
      if (item.when) parts.push(`时间：${item.when}`)
      if (item.background) parts.push(`背景：${clip(item.background, 80)}`)
      return parts.join('；')
    }).join('\n')
  const lines = rows.map(row => `[${row.tag}] ${row.role}：${row.text}`)
  return `【清单里现有的未完成事项】\n${openText}\n\n【新的对话片段，来自会话「${sessionLabel || '未命名会话'}」】\n${lines.join('\n\n')}`
}

function clippedText(value, max) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text) return undefined
  // clip() 的省略号也算一个字，保证结果不超过 spec 的上限。
  return Array.from(text).length <= max ? text : clip(text, max - 1)
}

function linksOf(value) {
  if (!Array.isArray(value)) return []
  const links = []
  for (const raw of value) {
    if (typeof raw === 'string' && isHttpUrl(raw)) {
      links.push({ url: raw, label: new URL(raw).host || raw })
      continue
    }
    if (!raw || typeof raw !== 'object' || !isHttpUrl(raw.url)) continue
    const label = clippedText(raw.label, 80) || new URL(raw.url).host || raw.url
    links.push({ url: raw.url, label })
  }
  return links.slice(0, 5)
}

/** 从模型输出里找出 JSON；找不到返回 undefined。 */
export function parseExtracted(text) {
  if (typeof text !== 'string') return undefined
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(text.slice(start, end + 1))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    return {
      items: Array.isArray(value.items) ? value.items : [],
      resolved: Array.isArray(value.resolved) ? value.resolved : [],
    }
  } catch {
    return undefined
  }
}

/**
 * 把模型抽出来的条目并进 extract 文件。
 * @param {object} args
 * @param {Array<object>} args.items 现有条目（原始 JSON 里的对象）
 * @param {{items: unknown[], resolved: unknown[]}} args.parsed
 * @param {number} args.now
 * @param {{ project?: string, projectKey?: string, sessionId?: string, sessionLabel?: string }} [args.source]
 * @returns {{ items: Array<object>, added: number, closed: number, addedItems: Array<object> }}
 */
export function mergeExtraction({ items, parsed, now, source = {} }) {
  const list = Array.isArray(items)
    ? items.filter(item => item !== null && typeof item === 'object' && !Array.isArray(item)).map(item => ({ ...item }))
    : []

  const resolved = new Map()
  for (const raw of parsed?.resolved ?? []) {
    if (typeof raw === 'string') resolved.set(raw.trim(), undefined)
    else if (raw && typeof raw === 'object' && typeof raw.id === 'string') {
      resolved.set(raw.id.trim(), clippedText(raw.note, 80))
    }
  }

  let closed = 0
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index]
    if (item.status !== 'open' || !resolved.has(item.id)) continue
    closed += 1
    const note = resolved.get(item.id)
    list[index] = {
      ...item,
      status: 'done',
      doneAt: new Date(now).toISOString(),
      doneNote: note ?? '已完成',
    }
  }

  const sameProject = item => !source.projectKey || !item.projectKey || item.projectKey === source.projectKey
  const openTitles = new Set(list
    .filter(item => item.status === 'open' && sameProject(item))
    .map(item => item.title))
  const addedItems = []
  for (const raw of parsed?.items ?? []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    if (!KINDS.includes(raw.kind)) continue
    const title = clippedText(raw.title, 30)
    if (!title || openTitles.has(title)) continue
    const kind = raw.kind
    const id = nextManualId(list, kind)
    const item = {
      id,
      kind,
      title,
      status: 'open',
      since: new Date(now).toISOString(),
    }
    const background = clippedText(raw.background, 120)
    if (background) item.background = background
    if (kind === 'ask') {
      const who = clippedText(raw.who, 40)
      const expect = clippedText(raw.expect, 200)
      const forward = clippedText(raw.forward, 3000)
      if (who) item.who = who
      if (expect) item.expect = expect
      if (forward) item.forward = forward
    } else if (kind === 'decide') {
      const options = clippedText(raw.options, 200)
      const suggestion = clippedText(raw.suggestion, 200)
      if (options) item.options = options
      if (suggestion) item.suggestion = suggestion
    } else if (kind === 'later') {
      const when = clippedText(raw.when, 60)
      const why = clippedText(raw.why, 120)
      if (when) item.when = when
      if (why) item.why = why
    }
    const links = linksOf(raw.links)
    if (links.length) item.links = links
    if (source.project) item.project = source.project
    if (source.projectKey) item.projectKey = source.projectKey
    if (source.sessionId) item.sessionId = source.sessionId
    if (source.sessionLabel) item.sessionLabel = source.sessionLabel
    const msg = typeof raw.msg === 'string' ? /^m(\d+)$/.exec(raw.msg.trim()) : undefined
    if (msg && source.seqOfTag) {
      const seq = source.seqOfTag.get(msg[0])
      if (typeof seq === 'number') item.sourceSeq = seq
    }
    list.push(item)
    openTitles.add(title)
    addedItems.push(item)
  }

  return { items: list, added: addedItems.length, closed, addedItems }
}

/** 给「起草转发」用的提示词。 */
export function formatDraftPrompt(item) {
  const parts = [
    `标题：${item.title}`,
    item.background ? `背景：${item.background}` : '',
    item.who ? `找谁：${item.who}` : '',
    item.expect ? `要对方回什么：${item.expect}` : '',
  ].filter(Boolean)
  return `请替用户写一段可以直接发给对方的中文消息，就下面这件事询问 / 回复对方。
要求：礼貌、具体、不要编造对话里没有的事实；只输出消息正文，不要解释，不要加标题。
${parts.join('\n')}`
}

/** 把模型起草的转发文字收干净：去掉代码围栏和多余引号，最多 3000 字。 */
export function cleanDraft(text) {
  let value = typeof text === 'string' ? text.trim() : ''
  value = value.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '').trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('“') && value.endsWith('”'))) {
    value = value.slice(1, -1).trim()
  }
  return clip(value, 3000)
}
