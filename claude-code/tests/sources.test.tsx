import { expect, test } from 'claude-code/testing'

import { HOME, LEDGER_PROJECT, LEDGER_SOURCES, NOW, PANE, PROJECTS, setup } from './helpers'

const line = (o: unknown) => JSON.stringify(o)
const BOT_CWD = '/home/user/work/game-bot'
const BOT_DIR = '-home-user-work-game-bot'
const LEDGER_DIR = '-home-user-work-acme'
const chatFile =
  [
    line({ type: 'custom-title', customTitle: '对战机器人训练' }),
    line({ type: 'user', uuid: 'a1', cwd: BOT_CWD, message: { role: 'user', content: '帮我看看对局数据的事' } }),
    line({
      type: 'assistant',
      uuid: 'a2',
      cwd: BOT_CWD,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: '训练还缺几场不同来源的对局录像，需要你找有录像的朋友要几场，最好包含不同段位和不同地图，这样特征更全面。另外每场最好附上对局时间和你自己的判断，方便之后做标注。录像文件名请带上日期和地图名，统一放进共享文件夹里，我这边会定期去取。',
          },
        ],
      },
    }),
    line({ type: 'user', uuid: 'a3', isSidechain: true, cwd: BOT_CWD, message: { role: 'user', content: '子任务里的话，不该被读到' } }),
  ].join('\n') + '\n'

function world(fake: ReturnType<typeof setup>['fake']) {
  fake.dirs[PROJECTS] = [
    { name: LEDGER_DIR, kind: 'dir', size: 0, mtimeMs: 0 },
    { name: BOT_DIR, kind: 'dir', size: 0, mtimeMs: 0 },
  ]
  fake.dirs[`${PROJECTS}/${LEDGER_DIR}`] = [{ name: 'l1.jsonl', kind: 'file', size: 9999, mtimeMs: NOW - 1000 }]
  fake.files[`${PROJECTS}/${LEDGER_DIR}/l1.jsonl`] = { text: line({ type: 'user', cwd: LEDGER_PROJECT }) + '\n', mtimeMs: NOW - 1000 }
  fake.dirs[`${PROJECTS}/${BOT_DIR}`] = [{ name: 'bot.jsonl', kind: 'file', size: chatFile.length * 3, mtimeMs: NOW - 1000 }]
  fake.files[`${PROJECTS}/${BOT_DIR}/bot.jsonl`] = { text: chatFile, mtimeMs: NOW - 1000 }
}

const REPLY = { items: [{ kind: 'ask', title: '找朋友要几场对局录像', who: '朋友', forward: '能发我几场录像吗？', msg: 'm2' }], resolved: [] }
const texts = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: string }[]> }) =>
  (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')

test('默认全部关闭：新项目不抽取；在「来源」里选自动抽取后才抽，并提示会花额度', async ($, on) => {
  const { clock, fake } = setup(on, { store: { sources: LEDGER_SOURCES }, reply: REPLY })
  world(fake)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'scan' })
  await clock.settle()
  expect(fake.prompts.length).toBe(0)

  await ui.press({ key: 'toggle-sources' })
  expect((await ui.find({ key: 'srcsel-acme' }))?.props?.value).toBe('file')
  expect((await ui.find({ key: 'srcsel-game-bot' }))?.props?.value).toBe('off')

  await ui.select({ key: 'srcsel-game-bot', value: 'extract' })
  await clock.settle()
  expect(fake.toasts.some(x => /模型.*额度/.test(x))).toBe(true)
  await ui.press({ key: 'scan' })
  await clock.settle()
  expect(fake.prompts.length).toBe(1)
  expect(fake.prompts[0]).toContain('会话「对战机器人训练」')
  expect(fake.prompts[0]).not.toContain('子任务里的话')
  expect(fake.reads.filter(p => p.includes(LEDGER_DIR) && p.endsWith('.jsonl')).length).toBeLessThanOrEqual(1)
  const b = (await ui.findAll({ type: 'Button' })).map(x => String(x.props?.label ?? ''))
  expect(b.some(x => /找朋友要几场对局录像/.test(x))).toBe(true)
  await ui.unmount()
})

test('关掉的来源：条目保留但默认隐藏，可切换「显示已关闭来源」', async ($, on) => {
  const { clock, fake } = setup(on, {
    store: {
      sources: { [BOT_CWD]: { mode: 'extract' } },
      items: [{ id: 'C-1', kind: 'ask', title: '找朋友要录像', status: 'open', project: 'game-bot', projectKey: BOT_CWD, sessionId: 'cs', sessionLabel: 'x', createdAt: NOW }],
    },
  })
  world(fake)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const has = async () => (await ui.findAll({ type: 'Button' })).some(x => /找朋友要录像/.test(String(x.props?.label ?? '')))
  expect(await has()).toBe(true)
  await ui.press({ key: 'toggle-sources' })
  await ui.select({ key: 'srcsel-game-bot', value: 'off' })
  await clock.settle()
  expect(await has()).toBe(false)
  await ui.press({ key: 'toggle-off' })
  expect(await has()).toBe(true)
  await ui.unmount()
})

test('/katheryne-source 命令：列出与设置', async ($, on) => {
  const { clock, fake } = setup(on, { store: { sources: LEDGER_SOURCES } })
  world(fake)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const list = (await $.command.run({ command: 'katheryne-source', args: '' } as never)) as { text?: string }
  expect(list.text).toContain('acme：记账文件')
  expect(list.text).toContain('game-bot：关闭')
  const set = (await $.command.run({ command: 'katheryne-source', args: 'game-bot extract' } as never)) as { text?: string }
  expect(set.text).toContain('自动抽取')
})

test('当前会话在记账文件项目下：对话结束不抽取', async ($, on) => {
  const { clock, fake } = setup(on, {
    store: { sources: LEDGER_SOURCES },
    root: `${LEDGER_PROJECT}/.claude/worktrees/x`,
    messages: [
      { role: 'user', text: '帮我问下运维备份的事', toolUses: [], uuid: 'u1' },
      { role: 'assistant', text: '需要你去找运维要一个存储桶，转发文字如下……', toolUses: [], uuid: 'u2' },
    ],
  })
  await $.session.start({ cwd: LEDGER_PROJECT, surface: 'desktop', isInteractive: true })
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'completed' } as never)
  await clock.settle()
  expect(fake.prompts.length).toBe(0)
})

test('新装：一个来源都没开时显示引导，三种开始方式', async ($, on) => {
  const { clock } = setup(on, { store: {} })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await texts(ui)).some(x => /还没有东西可列/.test(x))).toBe(true)
  expect(await ui.find({ key: 'guide-extract' })).toBeDefined()
  expect(await ui.find({ key: 'guide-file' })).toBeDefined()
  await ui.press({ key: 'guide-add' })
  expect(await ui.find({ key: 'add-title' })).toBeDefined()
  await ui.unmount()
})

test('手动添加：面板「＋」和 /katheryne add 都写进 ~/.katheryne/me.json，单独一组「我加的」；完成直接改文件，不提醒、不能回复', async ($, on) => {
  const { clock, fake } = setup(on, { store: {}, root: '/home/user/work/notes' })
  const ME = `${HOME}/.katheryne/me.json`
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await texts(ui)).some(x => /还没有东西可列/.test(x))).toBe(true)
  await ui.press({ key: 'toggle-add' })
  await ui.select({ key: 'add-kind', value: 'decide' })
  await ui.input({ key: 'add-title', text: '下周的分享要不要改成线上' })
  const r = (await $.command.run({ command: 'katheryne', args: 'add 问 找小王要上周的会议纪要' } as never)) as { text?: string }
  expect(r.text).toContain('已添加 Q-1')
  const file = JSON.parse(String(fake.files[ME]?.text))
  expect(file.owner).toBe('我自己')
  expect(file.items.map((i: { id: string; kind: string; status: string }) => `${i.id}:${i.kind}:${i.status}`)).toEqual(['D-1:decide:open', 'Q-1:ask:open'])
  expect(typeof file.items[0].since).toBe('string')
  const b = (await ui.findAll({ type: 'Button' })).map(x => String(x.props?.label ?? ''))
  expect(b).toContain('A1. 下周的分享要不要改成线上')
  expect(b).toContain('1. 找小王要上周的会议纪要')
  const t = await texts(ui)
  expect(t).toContain('我加的')
  expect(t.some(x => /还没有东西可列/.test(x))).toBe(false)
  expect(await ui.find({ key: 'reply-f-me-Q-1' })).toBeUndefined()
  // 自己加的不算新事项
  await clock.advance(15_000)
  expect(fake.toasts.some(x => /新事项|新增/.test(x))).toBe(false)
  // 完成：直接改文件，没有事件文件
  await ui.press({ key: 'done-f-me-Q-1' })
  const after = JSON.parse(String(fake.files[ME]?.text))
  expect(after.items.find((i: { id: string }) => i.id === 'Q-1').status).toBe('done')
  expect(fake.files[`${HOME}/.katheryne/me-events.jsonl`]).toBeUndefined()
  expect((await ui.findAll({ type: 'Button' })).some(x => String(x.props?.label) === '1. 找小王要上周的会议纪要')).toBe(false)
  // 文件在但读不懂：不覆盖
  fake.files[ME] = { text: '{"items": [', mtimeMs: NOW } as never
  const r2 = (await $.command.run({ command: 'katheryne', args: 'add 问 再加一条' } as never)) as { text?: string }
  expect(r2.text ?? '').not.toContain('已添加')
  expect(String(fake.files[ME]?.text)).toBe('{"items": [')
  expect(fake.toasts.some(x => /读不懂/.test(x))).toBe(true)
  await ui.unmount()
})

test('改名：第一次启动从旧 ai-inbox 的 store 拷数据，旧文件不动', async ($, on) => {
  const STORE_DIR = `${HOME}/.claude/plugins/store`
  const saved: Record<string, unknown> = {}
  const { clock, fake } = setup(on, { ownStore: saved })
  const old = {
    migrated: 3,
    sources: { '/x/proj': { mode: 'extract' } },
    trash: [{ id: 'D-5' }],
    fileMarks: { 'k:Q-1': { action: 'done', at: 1 } },
    offsets: { a: 10 },
    alive: { s: 1 },
    scanLock: { owner: 's', until: 1 },
  }
  const oldText = JSON.stringify(old)
  fake.dirs[STORE_DIR] = [{ name: 'ai-inbox_local-mods-35b7223d3b1b.json', kind: 'file', size: oldText.length, mtimeMs: NOW - 1 }]
  fake.files[`${STORE_DIR}/ai-inbox_local-mods-35b7223d3b1b.json`] = { text: oldText, mtimeMs: NOW - 1 }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(saved.trash).toEqual([{ id: 'D-5' }])
  expect(saved.sources).toEqual({ '/x/proj': { mode: 'extract' } })
  expect(saved.fileMarks).toEqual({ 'k:Q-1': { action: 'done', at: 1 } })
  expect(saved.offsets).toEqual({ a: 10 })
  expect(saved.migrated).toBe(3)
  expect(saved.scanLock).toBeUndefined()
  expect(saved.importedFrom).toMatchObject({ file: 'ai-inbox_local-mods-35b7223d3b1b.json', keys: 5 })
  expect(fake.writes.some(w => w.path.startsWith(STORE_DIR))).toBe(false)
  expect(fake.files[`${STORE_DIR}/ai-inbox_local-mods-35b7223d3b1b.json`]?.text).toBe(oldText)
})

test('改名：旧版没存来源（靠预设显示记账文件）时，按旧约定自动补上来源', async ($, on) => {
  const STORE_DIR = `${HOME}/.claude/plugins/store`
  const saved: Record<string, unknown> = {}
  const { clock, fake } = setup(on, { ownStore: saved })
  const old = { migrated: 3, trash: [], 'dircwd:-home-user-work-acme': LEDGER_PROJECT, 'dircwd:-home-user-work-acme--claude-worktrees-x': `${LEDGER_PROJECT}/.claude/worktrees/x` }
  const oldText = JSON.stringify(old)
  fake.dirs[STORE_DIR] = [{ name: 'ai-inbox_local-mods-abc123.json', kind: 'file', size: oldText.length, mtimeMs: NOW - 1 }]
  fake.files[`${STORE_DIR}/ai-inbox_local-mods-abc123.json`] = { text: oldText, mtimeMs: NOW - 1 }
  fake.dirs[`${HOME}/.claude/kk-todo`] = [{ name: 'acme.json', kind: 'file', size: 10, mtimeMs: NOW - 1 }]
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(saved.sources).toEqual({ [LEDGER_PROJECT]: { mode: 'file', file: '.claude/kk-todo/acme.json' } })
  expect((saved.importedFrom as { legacySources: unknown }).legacySources).toEqual(saved.sources)
})

test('换模型：/katheryne model 查看、修改、恢复默认', async ($, on) => {
  const own: Record<string, unknown> = {}
  setup(on, { ownStore: own })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const run = async (args: string) => ((await $.command.run({ command: 'katheryne', args } as never)) as { text?: string }).text ?? ''
  expect(await run('model')).toContain('现在用的模型：haiku')
  expect(await run('model sonnet')).toContain('已改用模型：sonnet')
  expect(own.model).toBe('sonnet')
  expect(await run('model')).toContain('现在用的模型：sonnet')
  expect(await run('model default')).toContain('已恢复默认模型：haiku')
  expect(own.model).toBeUndefined()
})

const EXTRACT = `${HOME}/.katheryne/extract-claude-code.json`
const EXTRACT_EVENTS = `${HOME}/.katheryne/extract-claude-code-events.jsonl`
const readExtract = (fake: ReturnType<typeof setup>['fake']) => JSON.parse(String(fake.files[EXTRACT]?.text))

test('自动抽取写进 ~/.katheryne/extract-claude-code.json（owner 自动抽取、无 ownerSession、编号 Q-），完成直接改文件', async ($, on) => {
  const own: Record<string, unknown> = { sources: { [BOT_CWD]: { mode: 'extract' } } }
  const { clock, fake } = setup(on, { ownStore: own, reply: REPLY })
  world(fake)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'scan' })
  await clock.settle()
  const f = readExtract(fake)
  expect(f.owner).toBe('Claude Code自动抽取')
  expect(f.ownerSession).toBeUndefined()
  expect(f.items.map((i: { id: string; status: string; projectKey: string }) => `${i.id}:${i.status}:${i.projectKey}`)).toEqual([`Q-1:open:${BOT_CWD}`])
  expect(typeof f.items[0].since).toBe('string')
  expect(own.items).toBeUndefined()
  await ui.press({ key: 'done-c-Q-1' })
  await clock.settle()
  const after = readExtract(fake).items[0]
  expect(after.status).toBe('done')
  expect(typeof after.doneAt).toBe('string')
  expect(fake.writes.some(w => w.path.endsWith('-events.jsonl'))).toBe(false)
  await ui.unmount()
})

test('1.4 以前存在 store 的抽取事项：第一次启动整份搬进文件，store 原样留着；只搬一次', async ($, on) => {
  const old = [{ id: 'C-1', kind: 'ask', title: '找朋友要录像', status: 'open', project: 'game-bot', projectKey: BOT_CWD, sessionId: 'cs', sessionLabel: 'x', createdAt: NOW }]
  const own: Record<string, unknown> = { sources: { [BOT_CWD]: { mode: 'extract' } }, items: old }
  const { clock, fake } = setup(on, { ownStore: own })
  world(fake)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  expect(readExtract(fake).items.map((i: { id: string; sessionId: string }) => `${i.id}:${i.sessionId}`)).toEqual(['C-1:cs'])
  expect(own.items).toEqual(old)
  expect(own.extractMigrated).toBe(true)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.findAll({ type: 'Button' })).some(x => /找朋友要录像/.test(String(x.props?.label ?? '')))).toBe(true)
  await ui.unmount()
})

test('extract-claude-code.json 读不懂：不覆盖，提示稍后再试', async ($, on) => {
  const { clock, fake } = setup(on, { store: { sources: { [BOT_CWD]: { mode: 'extract' } }, extractMigrated: true }, reply: REPLY })
  world(fake)
  fake.files[EXTRACT] = { text: '{"items": [', mtimeMs: NOW }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'scan' })
  await clock.settle()
  expect(String(fake.files[EXTRACT]?.text)).toBe('{"items": [')
  expect(fake.toasts.some(x => /extract-claude-code\.json 现在读不懂/.test(x))).toBe(true)
  await ui.unmount()
})

test('别的宿主写来的事件：完成 / 撤销由插件改回文件，只处理一次；办完超过 7 天的清掉', async ($, on) => {
  const own: Record<string, unknown> = { sources: { [BOT_CWD]: { mode: 'extract' } }, extractMigrated: true }
  const { clock, fake } = setup(on, { ownStore: own })
  world(fake)
  const old = new Date(NOW - 8 * 24 * 3600 * 1000).toISOString()
  fake.files[EXTRACT] = {
    text: JSON.stringify({
      owner: 'Claude Code自动抽取',
      items: [
        { id: 'Q-1', kind: 'ask', title: '找朋友要录像', status: 'open', projectKey: BOT_CWD },
        { id: 'D-1', kind: 'decide', title: '下周要不要发版', status: 'open', projectKey: BOT_CWD },
        { id: 'L-1', kind: 'later', title: '很早就办完的', status: 'done', doneAt: old, projectKey: BOT_CWD },
      ],
    }),
    mtimeMs: NOW,
  }
  fake.files[EXTRACT_EVENTS] = {
    text: [
      line({ id: 'Q-1', action: 'done', at: new Date(NOW).toISOString(), note: '已经问了' }),
      line({ id: 'D-1', action: 'dismiss', at: new Date(NOW).toISOString() }),
      line({ id: 'D-1', action: 'undo', at: new Date(NOW).toISOString() }),
    ].join('\n') + '\n',
    mtimeMs: NOW,
  }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const f = readExtract(fake)
  expect(f.items.map((i: { id: string; status: string; doneNote?: string }) => `${i.id}:${i.status}:${i.doneNote ?? ''}`)).toEqual(['Q-1:done:已经问了', 'D-1:open:'])
  expect(own.extractEventsSeen).toBe(3)
  const writes = fake.writes.filter(w => w.path === EXTRACT).length
  await clock.advance(16000)
  await clock.settle()
  expect(fake.writes.filter(w => w.path === EXTRACT).length).toBe(writes)
})
