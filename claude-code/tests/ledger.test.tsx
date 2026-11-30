import { expect, test } from 'claude-code/testing'

import { canReuse, daysWaiting, PARSER_VERSION } from '../hooks/register'
import { LEDGER_EVENTS, LEDGER_JSON, LEDGER_SOURCES, NOW, PANE, PROJECTS, setup } from './helpers'

const LEDGER = {
  updatedAt: new Date(NOW - 2 * 3600_000).toISOString(),
  doc: { label: '待办文档', url: 'https://docs.example.com/todo' },
  owner: '记账对话',
  items: [
    {
      id: 'Q-3',
      kind: 'ask',
      title: '找设计：确认首页配色',
      who: '设计',
      background: '首页改版有两套配色，要设计定一套',
      expect: '选哪一套，回一句就行',
      forward: '你好：\n首页改版做了两套配色。\n麻烦看一下选哪一套，回一句就行。',
      links: [{ label: '配色稿', url: 'https://docs.example.com/colors' }],
      status: 'open',
    },
    { id: 'D-1', kind: 'decide', title: '下周发版要不要延期', options: '延期 / 照常', suggestion: '照常，问题不大', status: 'open' },
    { id: 'L-4', kind: 'later', title: '删除旧测试环境', when: '12-03 之后', why: '不可逆', status: 'open' },
    { id: 'Q-9', kind: 'ask', title: '已经办完的一项', status: 'done', doneAt: new Date(NOW - 3600_000).toISOString(), doneNote: '已回复' },
  ],
}
const STORE = { sources: LEDGER_SOURCES }

const texts = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: string }[]> }) =>
  (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
const buttons = async (ui: { findAll: (q: { type: string }) => Promise<{ props?: Record<string, unknown> }[]> }) =>
  (await ui.findAll({ type: 'Button' })).map(b => String(b.props?.label ?? ''))
const mds = async (ui: { findAll: (q: { type: string }) => Promise<{ props?: Record<string, unknown> }[]> }) =>
  (await ui.findAll({ type: 'Markdown' })).map(m => String(m.props?.text ?? '')).join('\n')

async function open(
  $: Parameters<Parameters<typeof test>[1]>[0],
  clock: { settle: () => Promise<void> },
  cols = 60,
) {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  return $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: cols }, surface: 'desktop' })
}

// 一行「标签：正文」画成两段 Text，这里拼回来比较
const fields = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: string }[]> }) => {
  const t = await texts(ui)
  const out: string[] = []
  for (let i = 0; i < t.length; i++) if (/：$/.test(t[i] ?? '') && i + 1 < t.length) out.push(`${t[i]}${t[i + 1]}`)
  return out
}

test('默认排版：接近待办文档；能点的文字用链接色，和正文区分；没有主按钮', async ($, on) => {
  const { clock, fake } = setup(on, {
    store: {
      ...STORE,
      items: [
        { id: 'C-7', kind: 'ask', title: '另一个项目的事', status: 'open', project: 'other', projectKey: '/home/user/work/other', sessionId: 'x', sessionLabel: 'x', createdAt: NOW - 1000 },
      ],
    },
  })
  fake.files[LEDGER_JSON] = { text: JSON.stringify(LEDGER), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)

  const t = await texts(ui)
  const f = await fields(ui)
  const b = await buttons(ui)
  expect(t).toContain('acme')
  expect(t.some(x => /^最后更新 /.test(x))).toBe(true)
  expect(await ui.find({ type: 'Link', label: '打开待办文档 ↗' })).toBeDefined()
  expect(t.some(x => /^一、需要你去问 \/ 回复的 · 1$/.test(x))).toBe(true)
  expect(t.some(x => /^二、需要你决定的 · 2$/.test(x))).toBe(true)
  expect(t).toContain('A. 现在就能定')
  expect(t).toContain('B. 到时请你点头')
  expect(t.some(x => /^三、最近已办完 · 1$/.test(x))).toBe(true)
  expect(b).toContain('1. 找设计：确认首页配色')
  expect(b).toContain('A1. 下周发版要不要延期')
  expect(b).toContain('B1. 删除旧测试环境')
  expect(t).toContain('Q-3')
  expect(f).toContain('找谁：设计')
  expect(f).toContain('背景：首页改版有两套配色，要设计定一套')
  expect(f).toContain('要对方回：选哪一套，回一句就行')
  expect(f).toContain('可选：延期 / 照常')
  expect(f).toContain('建议：照常，问题不大')
  expect(f).toContain('什么时候：12-03 之后')
  expect(f).toContain('为什么要你点头：不可逆')
  // 标签是次要色、正文是主色
  const label = await ui.find({ type: 'Text', text: '找谁：' })
  expect(label?.props?.dimColor).toBe(true)
  // 默认展开：链接和转发原文都在
  expect(t).toContain('可直接转发：')
  expect(t).toContain('配色稿：')
  // 操作：安静的次要色文字，没有主按钮
  const i0 = b.indexOf('复制转发')
  expect(b.slice(i0, i0 + 4)).toEqual(['复制转发', '完成', '忽略', '回复'])
  const all = await ui.findAll({ type: 'Button' })
  expect(all.some(x => x.props?.variant === 'primary')).toBe(false)
  // 能点的文字和正文分开：复制转发 / 回复 / ▸ 用链接色，完成用 success，忽略用次要色
  const colorOf = async (text: string) => {
    const el = (await ui.findAll({ type: 'Text', text: new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }))[0]
    return el?.props?.dimColor ? 'dim' : el?.props?.color
  }
  expect(await colorOf('复制转发')).toBe('suggestion')
  expect(await colorOf('回复')).toBe('suggestion')
  expect(await colorOf('完成')).toBe('success')
  expect(await colorOf('忽略')).toBe('dim')
  expect(await colorOf(' ▾')).toBe('suggestion')
  // 按钮外面的彩色记号「›」：桌面版会丢掉按钮里文字的颜色，靠它区分能点的东西
  const marks = (await ui.findAll({ type: 'Text', text: /^›$/ })).map(x => (x.props?.dimColor ? 'dim' : x.props?.color))
  expect(marks).toContain('suggestion')
  expect(marks).toContain('success')
  expect(marks).toContain('dim')
  expect((await ui.find({ type: 'Text', text: '1. 找设计：确认首页配色' }))?.props?.bold).toBe(true)
  // 正文和标签颜色不变
  expect((await ui.find({ type: 'Text', text: '设计' }))?.props?.color).toBeUndefined()
  // 另一个项目的来源默认关闭：不显示
  expect(t.some(x => /另一个项目的事/.test(x))).toBe(false)
  expect(t.some(x => /^\d\d-\d\d：已经办完的一项：已回复$/.test(x))).toBe(true)
  const boxes = await ui.findAll({ type: 'Box' })
  expect(boxes.some(x => (x.props as { borderStyle?: string }).borderStyle)).toBe(false)
  await ui.unmount()
})

test('背景一律全文：展开、收起都不截断，也没有「展开 ▸」；收起只藏链接和转发原文', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  const LONG = '这是一段很长的背景说明，'.repeat(10) + '结尾在这里'
  const data = { ...LEDGER, items: LEDGER.items.map(i => (i.id === 'Q-3' ? { ...i, background: LONG } : i)) }
  fake.files[LEDGER_JSON] = { text: JSON.stringify(data), mtimeMs: NOW - 1000 }
  const ui = await open($, clock, 44)
  const full = async () => (await texts(ui)).some(x => x.includes('结尾在这里'))
  expect(await full()).toBe(true)
  expect(await ui.find({ key: 'bgmore-f-acme-Q-3' })).toBeUndefined()
  await ui.press({ key: 'open-f-acme-Q-3' })
  expect(await full()).toBe(true)
  expect(await ui.find({ key: 'bgmore-f-acme-Q-3' })).toBeUndefined()
  expect((await texts(ui)).includes('可直接转发：')).toBe(false)
  await ui.unmount()
})

test('升级后默认展开、背景全文；收起状态记在新键里，重新打开面板还在，其余条目仍展开', async ($, on) => {
  // 测试工具没法预置「别的版本留下的会话状态」，所以旧键 expanded 的情形测不到；代码里已经不再读这个旧键
  const { clock, fake } = setup(on, { store: STORE })
  const LONG = '旧版本条目的背景，'.repeat(12) + '最后一句'
  const data = { ...LEDGER, items: LEDGER.items.map(i => (i.id === 'Q-3' ? { ...i, background: LONG } : i)) }
  fake.files[LEDGER_JSON] = { text: JSON.stringify(data), mtimeMs: NOW - 1000 }
  let ui = await open($, clock, 44)
  let t = await texts(ui)
  expect(t).toContain('可直接转发：')
  expect(t).not.toContain(' ▸')
  expect(t.some(x => x.includes('最后一句'))).toBe(true)
  await ui.press({ key: 'open-f-acme-Q-3' })
  await ui.unmount()
  ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 44 }, surface: 'desktop' })
  t = await texts(ui)
  expect(t.filter(x => x === ' ▸').length).toBe(1)
  expect(t.filter(x => x === ' ▾').length).toBe(2)
  expect(t.some(x => x.includes('最后一句'))).toBe(true)
  await ui.unmount()
})

test('默认展开；点标题收起（只剩标题、关键字段和操作），再点展开', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify(LEDGER), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  let t = await texts(ui)
  expect(await fields(ui)).toContain('找谁：设计')
  expect(t).toContain('配色稿：')
  expect(t).toContain('可直接转发：')
  // 长转发文字默认只显示前两行
  expect(await mds(ui)).not.toContain('回一句就行。')
  await ui.press({ key: 'fwdmore-f-acme-Q-3' })
  expect(await mds(ui)).toContain('> 麻烦看一下选哪一套，回一句就行。')
  await ui.press({ key: 'open-f-acme-Q-3' })
  t = await texts(ui)
  expect(t).not.toContain('可直接转发：')
  expect(t).not.toContain('配色稿：')
  expect(t).toContain(' ▸')
  await ui.press({ key: 'open-f-acme-Q-3' })
  expect(await texts(ui)).toContain('可直接转发：')
  await ui.unmount()
})

test('已办完：默认 5 行概况；展开全部 = 全部变成详情（替换概况）；收起回到 5 行', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  const done = Array.from({ length: 8 }, (_, i) => ({
    id: `X-${i + 1}`,
    kind: 'ask',
    title: `办完的第 ${i + 1} 件`,
    background: `第 ${i + 1} 件的背景`,
    links: [{ label: '记录', url: `https://docs.example.com/x${i + 1}` }],
    status: 'done',
    doneAt: new Date(NOW - (i + 1) * 3600_000).toISOString(),
    doneNote: `第 ${i + 1} 件已经处理好了，结果正常`,
  }))
  fake.files[LEDGER_JSON] = { text: JSON.stringify({ ...LEDGER, items: [...LEDGER.items.slice(0, 3), ...done] }), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  const rows = async () => (await texts(ui)).filter(x => /^\d\d-\d\d：第 \d 件已经处理好了/.test(x))
  const details = async () => (await texts(ui)).filter(x => /^\d\d-\d\d　办完的第 \d 件$/.test(x))
  expect((await rows()).length).toBe(5)
  expect((await details()).length).toBe(0)
  await ui.press({ key: 'toggle-closed-/home/user/work/acme' })
  expect((await rows()).length).toBe(0)
  expect((await details()).length).toBe(8)
  expect(await fields(ui)).toContain('办完：第 2 件已经处理好了，结果正常')
  expect(await mds(ui)).toContain('第 2 件的背景')
  expect((await ui.findAll({ type: 'Link' })).filter(l => String(l.props?.href).startsWith('https://docs.example.com/x')).length).toBe(8)
  await ui.press({ key: 'toggle-closed-/home/user/work/acme' })
  expect((await rows()).length).toBe(5)
  expect((await details()).length).toBe(0)
  await ui.unmount()
})

test('记账文件正写到一半：30 秒内沿用上次内容不报错，一直坏才报红', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify(LEDGER), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  fake.files[LEDGER_JSON] = { text: '{"items": [ {"id": "Q-3", "ti', mtimeMs: NOW + 1 }
  await clock.advance(15_000)
  let t = await texts(ui)
  expect(t.some(x => /读不了/.test(x))).toBe(false)
  expect(t).toContain('Q-3')
  await clock.advance(30_000)
  t = await texts(ui)
  expect(t.some(x => /记账文件读不了/.test(x))).toBe(true)
  expect(t).toContain('Q-3')
  await ui.unmount()
})

test('事件文件写不进去：提示重试，本地不隐藏', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify(LEDGER), mtimeMs: NOW - 1000 }
  fake.failWrite = /-events\.jsonl$/
  const ui = await open($, clock)
  await ui.press({ key: 'done-f-acme-Q-3' })
  expect(fake.toasts.some(x => /没写进记账文件/.test(x))).toBe(true)
  expect(await ui.find({ key: 'done-f-acme-Q-3' })).toBeDefined()
  await ui.unmount()
})

test('点完成：写事件文件、本地先隐藏；撤销也写事件；数据文件不动', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify(LEDGER), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  await ui.press({ key: 'done-f-acme-Q-3' })
  const w = fake.writes.filter(x => x.path === LEDGER_EVENTS)
  expect(w.length).toBe(1)
  const ev = JSON.parse((w[0]?.text ?? '').trim())
  expect([ev.id, ev.action, typeof ev.at]).toEqual(['Q-3', 'done', 'string'])
  expect(await ui.find({ key: 'done-f-acme-Q-3' })).toBeUndefined()
  expect(fake.writes.some(x => x.path === LEDGER_JSON)).toBe(false)
  await ui.press({ key: 'dismiss-f-acme-D-1' })
  await ui.press({ key: 'undo-f-acme-D-1' })
  const lines = (fake.files[LEDGER_EVENTS]?.text ?? '').trim().split('\n').map(l => JSON.parse(l))
  expect(lines.map(l => `${l.id}:${l.action}`)).toEqual(['Q-3:done', 'D-1:dismiss', 'D-1:undo'])
  expect(await ui.find({ key: 'done-f-acme-D-1' })).toBeDefined()
  await ui.unmount()
})

test('数据超过 24 小时没更新：黄点、黄字', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify({ ...LEDGER, updatedAt: new Date(NOW - 30 * 3600_000).toISOString() }), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  const stale = await ui.find({ type: 'Text', text: /超过 24 小时没更新/ })
  expect(stale?.props?.color).toBe('warning')
  const dots = (await ui.findAll({ type: 'Text', text: /^●$/ })).map(d => d.props?.color)
  expect(dots).toContain('warning')
  await ui.unmount()
})

test('记账文件还没有：提示；全部办完：空状态一句话', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  let ui = await open($, clock)
  expect(await ui.find({ type: 'Text', text: /还没有记账文件/ })).toBeDefined()
  await ui.unmount()
  fake.files[LEDGER_JSON] = { text: JSON.stringify({ ...LEDGER, items: [LEDGER.items[3]] }), mtimeMs: NOW }
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'scan' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /acme 没有待你处理的事/ })).toBeDefined()
  await ui.unmount()
})

test('没写 ownerSession 的「回复」：也展开输入框，回车写一行 reply 事件，不复制', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify(LEDGER), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  await ui.press({ key: 'reply-f-acme-Q-3' })
  await ui.input({ key: 'reply-input-f-acme-Q-3', text: '设计说选第二套' })
  const ev = fake.files[LEDGER_EVENTS]?.text.trim().split('\n').map(l => JSON.parse(l)).pop()
  expect(ev).toEqual({ id: 'Q-3', action: 'reply', at: new Date(NOW).toISOString(), note: '设计说选第二套' })
  expect(fake.sends.length).toBe(0)
  expect(fake.copies.length).toBe(0)
  expect(fake.toasts.some(x => /已记下，记账对话下次同步时会看到/.test(x))).toBe(true)
  // 回复不改状态：这一条还挂着
  expect(await ui.find({ key: 'reply-f-acme-Q-3' })).toBeDefined()
  expect(await ui.find({ key: 'reply-input-f-acme-Q-3' })).toBeUndefined()
  await ui.unmount()
})

test('回复写不进事件文件：复制原文，输入框保留', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify(LEDGER), mtimeMs: NOW - 1000 }
  fake.failWrite = /-events\.jsonl$/
  const ui = await open($, clock)
  await ui.press({ key: 'reply-f-acme-Q-3' })
  await ui.input({ key: 'reply-input-f-acme-Q-3', text: '先放一放' })
  expect(fake.copies).toEqual(['关于 Q-3（找设计：确认首页配色）：先放一放'])
  expect(fake.toasts.some(x => /没写进记账文件.*去记账对话里粘贴/.test(x))).toBe(true)
  expect(await ui.find({ key: 'reply-input-f-acme-Q-3' })).toBeDefined()
  await ui.unmount()
})

test('没写 doc 的文件：不显示文档链接', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  const { doc: _d, ...noDoc } = LEDGER
  fake.files[LEDGER_JSON] = { text: JSON.stringify(noDoc), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  expect((await ui.findAll({ type: 'Link' })).some(l => /打开.*文档/.test(String(l.props?.label)))).toBe(false)
  await ui.unmount()
})

test('没有项目开自动抽取：平时不列会话目录，打开「来源」才列', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify(LEDGER), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  await clock.advance(11 * 60_000)
  expect(fake.lists.filter(x => x.startsWith(PROJECTS)).length).toBe(0)
  await ui.press({ key: 'scan' })
  await clock.settle()
  expect(fake.lists.filter(x => x.startsWith(PROJECTS)).length).toBe(0)
  await ui.press({ key: 'toggle-sources' })
  await clock.settle()
  expect(fake.lists.filter(x => x.startsWith(PROJECTS)).length).toBeGreaterThan(0)
  await ui.unmount()
})

test('写了 ownerSession：点「回复」展开输入框，回车直接发给那个会话', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify({ ...LEDGER, ownerSession: 'local_ledger-owner' }), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  await ui.press({ key: 'reply-f-acme-Q-3' })
  const input = await ui.find({ key: 'reply-input-f-acme-Q-3' })
  // 框一开始是空的；「关于 Q-3（…）：」发送时自动加在前面（rows=3 测试用的 CLI 不认，桌面版看截图）
  expect(input?.props?.value).toBeUndefined()
  await ui.input({ key: 'reply-input-f-acme-Q-3', text: '设计说选第二套' })
  expect(fake.sends).toEqual([{ to: 'local_ledger-owner', text: '关于 Q-3（找设计：确认首页配色）：设计说选第二套' }])
  expect(fake.files[LEDGER_EVENTS]?.text).toMatch(/"action":"reply".*"note":"设计说选第二套"/)
  expect(fake.toasts.some(x => /已发给记账对话/.test(x))).toBe(true)
  expect(fake.copies.length).toBe(0)
  expect(await ui.find({ key: 'reply-input-f-acme-Q-3' })).toBeUndefined()
  await ui.unmount()
})

test('回复直接发不出去：事件已写，不复制，提示下次同步', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify({ ...LEDGER, ownerSession: 'local_ledger-owner' }), mtimeMs: NOW - 1000 }
  fake.sendResult = { isDelivered: false, reason: '会话没在运行' }
  const ui = await open($, clock)
  await ui.press({ key: 'reply-f-acme-Q-3' })
  await ui.input({ key: 'reply-input-f-acme-Q-3', text: '先放一放' })
  expect(fake.sends.length).toBe(1)
  expect(fake.files[LEDGER_EVENTS]?.text).toMatch(/"action":"reply".*"note":"先放一放"/)
  expect(fake.copies.length).toBe(0)
  expect(fake.toasts.some(x => /已记下，记账对话下次同步时会看到/.test(x))).toBe(true)
  expect(await ui.find({ key: 'reply-input-f-acme-Q-3' })).toBeUndefined()
  await ui.unmount()
})

test('解析缓存带版本：旧版解析的结果（没有 parser 或版本不同）即使 mtime 没变也要重新解析', () => {
  const base = { key: 'k', project: 'acme', path: LEDGER_JSON, state: 'ok' as const, items: [], mtimeMs: 123 }
  // 0.14.0 留下的缓存：没有 parser 字段、也没有 ownerSession
  expect(canReuse(base, LEDGER_JSON, 123)).toBe(false)
  expect(canReuse({ ...base, parser: PARSER_VERSION - 1 }, LEDGER_JSON, 123)).toBe(false)
  expect(canReuse({ ...base, parser: PARSER_VERSION }, LEDGER_JSON, 123)).toBe(true)
  expect(canReuse({ ...base, parser: PARSER_VERSION }, LEDGER_JSON, 124)).toBe(false)
  expect(canReuse({ ...base, parser: PARSER_VERSION, state: 'bad' as const }, LEDGER_JSON, 123)).toBe(false)
})


test('没带链接的条目：不显示链接那一行', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  const items = LEDGER.items.map(({ links: _l, ...rest }) => rest)
  const { doc: _d, ...noDoc } = LEDGER
  fake.files[LEDGER_JSON] = { text: JSON.stringify({ ...noDoc, items }), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  expect((await ui.findAll({ type: 'Link' })).length).toBe(0)
  expect((await texts(ui)).some(x => /^配色稿：/.test(x))).toBe(false)
  await ui.unmount()
})

test('已等几天：文件写了 since 就按它算，三天起黄色；没写的从第一次读到算起；不到一天不显示', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  const items = [
    { ...LEDGER.items[0], since: new Date(NOW - 4 * 86400_000 - 60_000).toISOString() },
    { id: 'Q-5', kind: 'ask', title: '刚加的一问', status: 'open' },
    { id: 'Q-6', kind: 'ask', title: '前天的一问', createdAt: new Date(NOW - 2 * 86400_000 - 60_000).toISOString(), status: 'open' },
  ]
  fake.files[LEDGER_JSON] = { text: JSON.stringify({ ...LEDGER, items }), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  const four = await ui.find({ type: 'Text', text: '已等 4 天' })
  expect(four?.props?.color).toBe('warning')
  const two = await ui.find({ type: 'Text', text: '已等 2 天' })
  expect(two?.props?.dimColor).toBe(true)
  expect((await texts(ui)).filter(x => /^已等 /.test(x)).length).toBe(2)
  await ui.unmount()
})

test('daysWaiting：整天数，未来或没有时间算 0', () => {
  expect(daysWaiting(undefined, NOW)).toBe(0)
  expect(daysWaiting(NOW + 1000, NOW)).toBe(0)
  expect(daysWaiting(NOW - 86400_000 + 1, NOW)).toBe(0)
  expect(daysWaiting(NOW - 86400_000, NOW)).toBe(1)
  expect(daysWaiting(NOW - 3.5 * 86400_000, NOW)).toBe(3)
})

test('采纳建议：写完成事件（带说明）、本地先隐藏、告诉维护者；没有建议的不显示', async ($, on) => {
  const { clock, fake } = setup(on, { store: STORE })
  fake.files[LEDGER_JSON] = { text: JSON.stringify({ ...LEDGER, ownerSession: 'local_ledger-owner' }), mtimeMs: NOW - 1000 }
  const ui = await open($, clock)
  expect(await ui.find({ key: 'adopt-f-acme-L-4' })).toBeUndefined()
  expect(await ui.find({ key: 'adopt-f-acme-Q-3' })).toBeUndefined()
  await ui.press({ key: 'adopt-f-acme-D-1' })
  const ev = JSON.parse(String(fake.files[LEDGER_EVENTS]?.text).trim().split('\n').pop() ?? '{}')
  expect(ev.id).toBe('D-1')
  expect(ev.action).toBe('done')
  expect(ev.note).toBe('按建议：照常，问题不大')
  expect(fake.sends).toEqual([{ to: 'local_ledger-owner', text: '关于 D-1（下周发版要不要延期）：我采纳建议——照常，问题不大' }])
  expect(fake.toasts.some(x => /D-1 已采纳建议，已告诉记账对话/.test(x))).toBe(true)
  expect(await ui.find({ key: 'adopt-f-acme-D-1' })).toBeUndefined()
  expect((await texts(ui)).some(x => /按建议：照常，问题不大，等记账对话同步/.test(x))).toBe(true)
  await ui.unmount()
})
