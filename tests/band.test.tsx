import { expect, test } from 'claude-code/testing'

import { diffNew, pruneFresh } from '../hooks/register'
import { LEDGER_JSON, LEDGER_SOURCES, NOW, PANE, setup } from './helpers'

const BAND = {
  plugin: 'katheryne',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const ITEMS = [
  { id: 'Q-3', kind: 'ask', title: '找设计：确认首页配色', since: new Date(NOW - 4 * 86400_000 - 60_000).toISOString(), status: 'open' },
  { id: 'D-1', kind: 'decide', title: '下周发版要不要延期', suggestion: '照常', status: 'open' },
  { id: 'D-2', kind: 'decide', title: '换不换供应商', status: 'open' },
]
const ledger = (items: unknown[]) => JSON.stringify({ updatedAt: new Date(NOW).toISOString(), owner: '记账对话', items })

const texts = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: string }[]> }) =>
  (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')

async function start($: Parameters<Parameters<typeof test>[1]>[0], clock: { settle: () => Promise<void> }) {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
}

test('横条：面板关着也显示要你定 / 要问的数目和最久等几天，三天起黄色，能点开面板', async ($, on) => {
  const { clock, fake } = setup(on, { ownStore: { sources: LEDGER_SOURCES } })
  fake.files[LEDGER_JSON] = { text: ledger(ITEMS), mtimeMs: NOW - 1000 }
  await start($, clock)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const t = await texts(ui)
  expect(t).toContain('Katheryne  要你定 2 · 要问 1')
  expect((await ui.find({ type: 'Text', text: '最久等 4 天' }))?.props?.color).toBe('warning')
  expect(await ui.find({ key: 'band-open' })).toBeDefined()
  expect(await ui.find({ key: 'band-ack' })).toBeUndefined()
  // 面板开着（被盖住）时点「打开」：先关再开，带 focus，才会调到前面
  expect(fake.opens.map(o => o.id)).toEqual(['katheryne'])
  await ui.press({ key: 'band-open' })
  expect(fake.closes).toEqual(['katheryne'])
  expect(fake.opens).toEqual([{ id: 'katheryne', focus: true }])
  await ui.unmount()
})

test('横条：没有在等的事就不占地方；问卷占着横条时让开', async ($, on) => {
  on('ui.render', { component: 'AbovePrompt' }, (_$, e) => {
    const { Text } = _$.ui.resolve(e)
    return <Text>（空）</Text>
  })
  const { clock, fake } = setup(on, { ownStore: { sources: LEDGER_SOURCES } })
  fake.files[LEDGER_JSON] = { text: ledger([{ ...ITEMS[0], status: 'done' }]), mtimeMs: NOW - 1000 }
  await start($, clock)
  let ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await texts(ui)).some(x => /Katheryne/.test(x))).toBe(false)
  await ui.unmount()
  fake.files[LEDGER_JSON] = { text: ledger(ITEMS), mtimeMs: NOW + 1 }
  await clock.advance(15_000)
  ui = await $.ui.mount({ ...BAND, props: { ...BAND.props, hasSurvey: true }, surface: 'desktop' })
  expect((await texts(ui)).some(x => /Katheryne/.test(x))).toBe(false)
  await ui.unmount()
})

test('新事项：第一次运行只记下不提醒；之后记账文件里多出来的条目弹提示、横条和面板标「新」，点「知道了」消掉', async ($, on) => {
  const store: Record<string, unknown> = { sources: LEDGER_SOURCES }
  const { clock, fake } = setup(on, { ownStore: store })
  fake.files[LEDGER_JSON] = { text: ledger(ITEMS), mtimeMs: NOW - 1000 }
  await start($, clock)
  expect(fake.toasts.some(x => /新事项|新增/.test(x))).toBe(false)
  expect((store.seenKeys as string[]).length).toBe(3)

  fake.files[LEDGER_JSON] = {
    text: ledger([...ITEMS, { id: 'Q-7', kind: 'ask', title: '发给运营的补推通知', status: 'open' }]),
    mtimeMs: NOW + 1,
  }
  await clock.advance(15_000)
  expect(fake.toasts).toContain('Katheryne 新事项（要问）：发给运营的补推通知　来自记账对话')

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await texts(band)).toContain('新：发给运营的补推通知')
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await texts(pane)).filter(x => x === '新').length).toBe(1)

  // 再同步一次不会重复提醒
  const before = fake.toasts.length
  fake.files[LEDGER_JSON] = { ...fake.files[LEDGER_JSON], mtimeMs: NOW + 2 } as { text: string; mtimeMs: number }
  await clock.advance(15_000)
  expect(fake.toasts.length).toBe(before)

  await band.press({ key: 'band-ack' })
  expect(await texts(band)).not.toContain('新：发给运营的补推通知')
  expect((await texts(pane)).includes('新')).toBe(false)
  expect(store.fresh).toEqual({})
  await band.unmount()
  await pane.unmount()
})

test('新事项：点开或收起那一条就算看过；一次多条合成一条提示', async ($, on) => {
  const store: Record<string, unknown> = { sources: LEDGER_SOURCES, seenKeys: [] }
  const { clock, fake } = setup(on, { ownStore: store })
  fake.files[LEDGER_JSON] = { text: ledger(ITEMS), mtimeMs: NOW - 1000 }
  await start($, clock)
  expect(fake.toasts).toContain('Katheryne 新增 3 条：找设计：确认首页配色、下周发版要不要延期、换不换供应商')
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await texts(pane)).filter(x => x === '新').length).toBe(3)
  await pane.press({ key: 'open-f-acme-D-1' })
  expect((await texts(pane)).filter(x => x === '新').length).toBe(2)
  expect(Object.keys(store.fresh as object).sort()).toEqual(['f-acme-D-2', 'f-acme-Q-3'])
  await pane.unmount()
})

test('diffNew / pruneFresh：第一次不算新；「新」一天后或办完就拿掉', () => {
  expect(diffNew(undefined, ['a', 'b'], ['a'])).toEqual({ newKeys: [], seen: ['a', 'b'] })
  expect(diffNew(['a'], ['a', 'b', 'c'], ['b', 'a'])).toEqual({ newKeys: ['b'], seen: ['a', 'b', 'c'] })
  expect(pruneFresh({ a: NOW - 1000, b: NOW - 86400_000, c: NOW }, ['a', 'b'], NOW)).toEqual({ a: NOW - 1000 })
})
