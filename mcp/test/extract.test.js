/**
 * 0.2.0 新增：回复写事件（spec 第 2、3 节）、自动抽取（spec 第 8 节）。
 * Codex 的对话库用 node:sqlite 造一份假的，模型用假的 codex 可执行文件或假对象代替，只读写临时目录。
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { appendEventLine } from '../src/io.js'
import { ExtractLedger, Extractor, mergeExtraction, parseModelJson } from '../src/extract.js'
import { KatheryneHost } from '../src/host.js'
import { cheapestModel, createCodexData, runCodexModel } from '../../codex/src/codex-data.js'

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const FIXTURES = join(REPO, 'spec/fixtures')
const HOOK = join(REPO, 'codex/plugin/hooks/katheryne-hook.js')
const NOW = Date.parse('2027-01-15T08:00:00Z')
const DAY = 24 * 60 * 60 * 1000

/** 和 Codex 26.x 一样的表名和用到的列。 */
function makeCodexHome(dir) {
  const state = new DatabaseSync(join(dir, 'state_5.sqlite'))
  state.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, source TEXT, archived INTEGER DEFAULT 0,
    updated_at INTEGER, updated_at_ms INTEGER)`)
  const history = new DatabaseSync(join(dir, 'thread_history_1.sqlite'))
  history.exec(`CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,
    created_at_ms INTEGER, item_json TEXT, item_type TEXT);
    CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, status TEXT, final_agent_item_id TEXT)`)
  let ordinal = 0
  return {
    thread(id, { cwd, title = '对话', source = 'vscode', updatedAtMs = NOW }) {
      state.prepare('INSERT INTO threads (id, cwd, title, source, updated_at, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, cwd, title, source, Math.floor(updatedAtMs / 1000), updatedAtMs)
    },
    user(threadId, text, turn = 't1') {
      ordinal += 1
      history.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(threadId, turn, `u${ordinal}`, ordinal, NOW, JSON.stringify({ type: 'userMessage', id: `u${ordinal}`, content: [{ type: 'text', text }] }), 'userMessage')
    },
    agent(threadId, text, { turn = 't1', phase = 'final_answer' } = {}) {
      ordinal += 1
      history.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(threadId, turn, `a${ordinal}`, ordinal, NOW, JSON.stringify({ type: 'agentMessage', id: `a${ordinal}`, text, phase }), 'agentMessage')
      return `a${ordinal}`
    },
    turn(threadId, turn, status, finalItem) {
      history.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?)').run(threadId, turn, status, finalItem ?? null)
    },
    close() {
      state.close()
      history.close()
    },
  }
}

const EXTRACTED = {
  items: [
    { kind: 'ask', title: '找财务确认发票抬头', background: '报销要用', who: '财务', expect: '抬头和税号', forward: '', options: '', suggestion: '', when: '', why: '', links: ['https://docs.example.com/x', 'ftp://bad'], msg: 'm2' },
    { kind: 'decide', title: '周五要不要发版', background: '', who: '', expect: '', forward: '', options: '发 / 不发', suggestion: '发', when: '', why: '', links: [], msg: 'm2' },
    { kind: 'other', title: '认不出类别', links: [] },
  ],
  resolved: [],
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-extract-'))
  const ledgerDir = join(dir, 'katheryne')
  await mkdir(ledgerDir, { recursive: true })
  const stateDir = join(ledgerDir, '.state', 'codex')
  const ledger = new ExtractLedger({ path: join(ledgerDir, 'extract-codex.json'), owner: 'Codex 自动抽取', stateDir, clock: () => NOW })
  return { dir, ledgerDir, stateDir, ledger }
}

test('mergeExtraction：新增、同标题不重复、resolved 办完、链接只认 http(s)', () => {
  const items = [{ id: 'Q-1', kind: 'ask', title: '旧事', status: 'open', project: '/p' }]
  const first = mergeExtraction(items, { ...EXTRACTED, resolved: [{ id: 'Q-1', note: '已经问了' }] }, { project: '/p', session: 's1' }, NOW)
  assert.deepEqual(first.added.map(item => item.id), ['Q-2', 'D-1'])
  assert.equal(first.closed, 1)
  assert.equal(first.items[0].status, 'done')
  assert.equal(first.items[0].doneNote, '已经问了')
  const q2 = first.items.find(item => item.id === 'Q-2')
  assert.deepEqual(q2.links, [{ url: 'https://docs.example.com/x' }])
  assert.equal(q2.forward, undefined, '空字段不写')
  assert.equal(q2.project, '/p')
  const again = mergeExtraction(first.items, EXTRACTED, { project: '/p' }, NOW)
  assert.equal(again.added.length, 0, '同标题的未完成事项不重复加')
  assert.deepEqual(parseModelJson('前面有字 {"items":[],"resolved":[]} 后面也有'), { items: [], resolved: [] })
  assert.equal(parseModelJson('不是 JSON'), undefined)
})

test('codex-data：只读用户自己的对话，过滤系统注入和过程消息', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-codexhome-'))
  try {
    const db = makeCodexHome(dir)
    db.thread('t-app', { cwd: '/proj', title: '做清单' })
    db.thread('t-exec', { cwd: '/proj', source: 'exec' })
    db.thread('t-sub', { cwd: '/proj', source: '{"subagent":{"other":"guardian"}}' })
    db.user('t-app', '# AGENTS.md instructions\n不算对话')
    db.user('t-app', '帮我问一下财务发票抬头')
    db.agent('t-app', '我先看看', { phase: 'commentary' })
    const final = db.agent('t-app', '需要你本人去问财务')
    db.turn('t-app', 't1', 'completed', final)
    db.close()

    const data = createCodexData({ CODEX_HOME: dir })
    assert.deepEqual((await data.listProjects()).map(project => [project.cwd, project.threads]), [['/proj', 1]])
    assert.deepEqual((await data.listThreads('/proj')).map(thread => thread.id), ['t-app'])
    const { rows, lastOrdinal } = await data.readMessages('t-app', -1)
    assert.deepEqual(rows.map(row => `${row.role}:${row.text}`), ['user:帮我问一下财务发票抬头', 'assistant:需要你本人去问财务'])
    assert.equal(lastOrdinal, 4)
    assert.equal((await data.readMessages('t-app', 4)).rows.length, 0)
    assert.equal(await data.turnSettled('t-app', 't1'), true)
    assert.equal(await data.turnSettled('t-app', 'nope'), false)
    assert.equal(await data.threadInfo('t-exec'), null, 'codex exec 跑出来的对话不算')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('最便宜的模型：取模型目录里可见、写着 affordable 的最新一档', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-models-'))
  try {
    await writeFile(join(dir, 'models_cache.json'), JSON.stringify([
      { slug: 'big', description: 'Most capable', visibility: 'list', priority: 1 },
      { slug: 'hidden-cheap', description: 'Fast and affordable', visibility: 'hide', priority: 2 },
      { slug: 'luna-new', description: 'Fast and affordable model', visibility: 'list', priority: 3 },
      { slug: 'luna-old', description: 'Legacy fast and affordable', visibility: 'list', priority: 9 },
    ]))
    assert.equal(cheapestModel({ CODEX_HOME: dir }), 'luna-new')
    assert.equal(cheapestModel({ CODEX_HOME: join(dir, 'none') }), 'gpt-6-luna')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** 假的 codex：记下参数和 stdin，把 $FAKE_OUT 的内容写到 -o 指定的文件。 */
async function fakeCodex(dir, output) {
  const bin = join(dir, 'fake-codex')
  await writeFile(join(dir, 'out.json'), output)
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const input = fs.readFileSync(0, 'utf8')
fs.appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))}, JSON.stringify({ args, input, nested: process.env.KATHERYNE_NESTED }) + '\\n')
fs.writeFileSync(args[args.indexOf('-o') + 1], fs.readFileSync(${JSON.stringify(join(dir, 'out.json'))}, 'utf8'))
`)
  await chmod(bin, 0o755)
  return {
    bin,
    async calls() {
      const text = await readFile(join(dir, 'calls.jsonl'), 'utf8').catch(() => '')
      return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line)) : []
    },
  }
}

test('runCodexModel：一次性、不留记录、不加载用户配置和 hooks，prompt 走 stdin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-runmodel-'))
  try {
    const fake = await fakeCodex(dir, '{"items":[],"resolved":[]}')
    const text = await runCodexModel('你好', { model: 'luna-new', schema: { type: 'object' }, env: { ...process.env, KATHERYNE_CODEX_BIN: fake.bin } })
    assert.equal(text, '{"items":[],"resolved":[]}')
    const [call] = await fake.calls()
    for (const flag of ['exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '--output-schema']) assert.ok(call.args.includes(flag), flag)
    assert.equal(call.args[call.args.indexOf('-m') + 1], 'luna-new')
    assert.equal(call.args[call.args.indexOf('-s') + 1], 'read-only')
    assert.equal(call.args[call.args.indexOf('--disable') + 1], 'hooks')
    assert.ok(call.args.includes('model_reasoning_effort="low"'))
    assert.equal(call.args.at(-1), '-')
    assert.equal(call.input, '你好')
    assert.equal(call.nested, '1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('自动抽取：按项目开关、按对话游标；新条目照第 5 节提醒；抽取那份没有回复、能起草转发', async () => {
  const { dir, ledgerDir, stateDir, ledger } = await setup()
  try {
    const messages = { 't-1': [{ role: 'user', text: '帮我问一下财务发票抬头' }, { role: 'assistant', text: '这得你本人去问财务' }] }
    const info = { 't-1': { id: 't-1', cwd: '/proj', title: '报销', updatedAtMs: NOW }, 't-old': { id: 't-old', cwd: '/proj', title: '旧', updatedAtMs: NOW - 3 * DAY } }
    const data = {
      listProjects: async () => [{ cwd: '/proj', threads: 2, updatedAtMs: NOW }],
      listThreads: async () => Object.values(info),
      threadInfo: async id => info[id] ?? null,
      readMessages: async (id, after) => {
        const rows = messages[id] ?? []
        return { rows: rows.filter((_, index) => index > after), lastOrdinal: rows.length - 1 }
      },
    }
    const prompts = []
    let output = JSON.stringify(EXTRACTED)
    const model = { run: async prompt => { prompts.push(prompt); return output }, defaultModel: async () => 'luna-new' }
    const extractor = new Extractor({ stateDir, ledger, data, model, clock: () => NOW })

    assert.equal((await extractor.runThread('t-1')).skipped, '这个项目没开自动抽取')
    assert.equal(prompts.length, 0, '默认关闭：不调模型')

    await extractor.setProject('/proj', true)
    const first = await extractor.runThread('t-1')
    assert.deepEqual([first.ok, first.added], [true, 2])
    assert.match(prompts[0], /\[m1\] 用户：帮我问一下财务发票抬头/)
    const file = JSON.parse(await readFile(ledger.path, 'utf8'))
    assert.equal(file.owner, 'Codex 自动抽取')
    assert.equal(file.ownerSession, undefined)
    assert.deepEqual(file.items.map(item => item.id), ['Q-1', 'D-1'])

    assert.equal((await extractor.runThread('t-1')).skipped, '没有新消息')
    assert.equal(prompts.length, 1, '游标之后没有新消息就不调模型')

    const cross = await extractor.crossScan()
    assert.equal(cross.added, 0)
    assert.equal(prompts.length, 1, '打开开关前一天以前就不活跃的旧对话不回头整理')

    // 宿主显示：抽取那份由插件自己维护
    const host = new KatheryneHost({ stateDir, ledgerDir, mePath: join(dir, 'me.json'), clock: () => NOW, extractLedger: ledger, draft: id => extractor.draftForward(id) })
    const view = await host.refresh()
    const group = view.groups.find(candidate => candidate.selfMaintained)
    assert.equal(group.name, 'Codex 自动抽取')
    const q1 = view.items.find(item => item.id === 'Q-1')
    assert.equal(q1.isNew, true, '第一批抽出来的也算新事项')
    assert.equal(view.notice, 'Katheryne 新增 2 条：找财务确认发票抬头、周五要不要发版')
    assert.deepEqual([q1.canReply, q1.canDraft], [false, true])

    const refused = await host.reply(group.key, 'Q-1', '你好')
    assert.equal(refused.ok, false)

    output = '你好，麻烦把报销用的发票抬头和税号发我一下，谢谢！'
    const drafted = await host.draft(group.key, 'Q-1')
    assert.equal(drafted.ok, true)
    const afterDraft = JSON.parse(await readFile(ledger.path, 'utf8'))
    assert.equal(afterDraft.items[0].forward, output)

    // 动作直接改文件，不写事件
    const done = await host.action(group.key, 'Q-1', 'done')
    assert.equal(done.message, 'Q-1 已完成')
    assert.equal(JSON.parse(await readFile(ledger.path, 'utf8')).items[0].status, 'done')
    await assert.rejects(stat(join(ledgerDir, 'extract-codex-events.jsonl')))
    const doneItem = done.view.items.find(item => item.id === 'Q-1')
    assert.equal(doneItem.canUndo, true)
    await host.action(group.key, 'Q-1', 'undo')
    assert.equal(JSON.parse(await readFile(ledger.path, 'utf8')).items[0].status, 'open')
    const adopted = await host.action(group.key, 'D-1', 'adopt')
    assert.equal(adopted.ok, true)
    assert.equal(JSON.parse(await readFile(ledger.path, 'utf8')).items[1].doneNote, '按建议：发')

    // 别的宿主（比如 DSH 版）对这份文件点完成，会写事件；插件读到后改回文件，只应用一次
    await appendEventLine(join(ledgerDir, 'extract-codex-events.jsonl'), { id: 'Q-1', action: 'dismiss', at: new Date(NOW).toISOString() })
    await host.refresh()
    const afterEvent = JSON.parse(await readFile(ledger.path, 'utf8'))
    assert.equal(afterEvent.items[0].status, 'done')
    assert.equal(afterEvent.items[0].doneNote, '已忽略')
    await host.action(group.key, 'Q-1', 'undo')
    await host.refresh()
    assert.equal(JSON.parse(await readFile(ledger.path, 'utf8')).items[0].status, 'open', '同一条事件不重复应用')

    // 新消息说已经处理：resolved 办完
    messages['t-1'].push({ role: 'user', text: '财务那边我问过了，抬头拿到了' })
    output = JSON.stringify({ items: [], resolved: [{ id: 'Q-1', note: '你已经问到抬头' }] })
    const third = await extractor.runThread('t-1')
    assert.equal(third.closed, 1)
    assert.match(prompts.at(-1), /Q-1 找财务确认发票抬头/, '现有未完成事项交给模型对照')
    assert.match(prompts.at(-1), /\[m1\] 用户：财务那边我问过了/, '只送游标之后的新消息，编号按这一批从 m1 起')
    assert.doesNotMatch(prompts.at(-1), /帮我问一下财务发票抬头/)

    output = '不是 JSON'
    messages['t-1'].push({ role: 'user', text: '再来一句' })
    const bad = await extractor.runThread('t-1')
    assert.deepEqual([bad.ok, bad.error], [false, '模型输出不是 JSON'])
    assert.equal((await extractor.settings.load()).lastRun.error, '模型输出不是 JSON')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('抽取文件读不懂时不覆盖', async () => {
  const { dir, ledger } = await setup()
  try {
    await writeFile(ledger.path, '{"items": [')
    const result = await ledger.merge(EXTRACTED, { project: '/p' })
    assert.equal(result.ok, false)
    assert.equal(await readFile(ledger.path, 'utf8'), '{"items": [')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('回复：先写 reply 事件；有 Codex 会话再直发；写失败才带回原文让界面复制', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-reply-'))
  try {
    const ledgerDir = join(dir, 'k')
    await mkdir(ledgerDir)
    const ledgerPath = join(ledgerDir, 'work.json')
    const raw = JSON.parse(await readFile(join(FIXTURES, 'ledger-1.json'), 'utf8'))
    await writeFile(ledgerPath, JSON.stringify({ ...raw, ownerSession: '01a1b951-5d45-7bb3-aaeb-35c8828ab2a8' }))
    const sent = []
    const host = new KatheryneHost({
      stateDir: join(dir, 'state'),
      ledgerDir,
      mePath: join(dir, 'me.json'),
      clock: () => NOW,
      sendToOwner: async (source, message) => { sent.push(message); return { sent: true } },
    })
    await host.refresh()

    const long = '好'.repeat(2100)
    const ok = await host.reply(undefined, 'Q-6', long)
    assert.deepEqual([ok.ok, ok.sent, ok.message], [true, true, '已发给记账对话'])
    assert.equal(Array.from(ok.event.note).length, 2000, 'note 最多 2000 字')
    assert.equal(sent[0], `关于 Q-6（前天的一问）：${'好'.repeat(2000)}`)
    const event = JSON.parse((await readFile(join(ledgerDir, 'work-events.jsonl'), 'utf8')).trim())
    assert.deepEqual(Object.keys(event), ['id', 'action', 'at', 'note'])

    // 直发失败不用复制：事件已经写了
    host.sendToOwnerImpl = async () => ({ sent: false, reason: '会话不在' })
    const queued = await host.reply(undefined, 'Q-6', '再补一句')
    assert.deepEqual([queued.ok, queued.message], [true, '已记下，记账对话下次同步时会看到'])

    // 事件写不进去：带回原文，界面复制
    await rm(join(ledgerDir, 'work-events.jsonl'))
    await mkdir(join(ledgerDir, 'work-events.jsonl'))
    const failed = await host.reply(undefined, 'Q-6', '写不进去')
    assert.equal(failed.ok, false)
    assert.equal(failed.copy, true)
    assert.equal(failed.replyMessage, '关于 Q-6（前天的一问）：写不进去')
    assert.match(failed.error, /^没写进记账文件，已复制，去记账对话那里粘贴/)

    assert.equal((await host.reply('me', 'Q-1', '你好')).ok, false, '手动那份没有回复')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Codex Stop hook：项目开了自动抽取就整理当前对话（构建产物 + 假的 codex）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-stophook-'))
  try {
    const home = join(dir, 'home')
    const codexHome = join(dir, 'codex')
    await mkdir(join(home, '.katheryne', '.state', 'codex'), { recursive: true })
    await mkdir(codexHome)
    const db = makeCodexHome(codexHome)
    db.thread('t-1', { cwd: '/proj', title: '报销', updatedAtMs: Date.now() })
    db.user('t-1', '帮我问一下财务发票抬头')
    const final = db.agent('t-1', '这得你本人去问财务')
    db.turn('t-1', 'turn-1', 'completed', final)
    db.close()
    const fake = await fakeCodex(dir, JSON.stringify(EXTRACTED))
    const env = { HOME: home, PATH: process.env.PATH, CODEX_HOME: codexHome, KATHERYNE_CODEX_BIN: fake.bin }
    const input = JSON.stringify({ session_id: 't-1', turn_id: 'turn-1', cwd: '/proj', hook_event_name: 'Stop' })

    spawnSync(process.execPath, [HOOK, 'stop'], { env, input, encoding: 'utf8' })
    assert.equal((await fake.calls()).length, 0, '项目没打开：不调模型')

    await writeFile(join(home, '.katheryne', '.state', 'codex', 'extract.json'), JSON.stringify({ projects: { '/proj': { enabled: true, enabledAt: Date.now() } } }))
    const run = spawnSync(process.execPath, [HOOK, 'stop'], { env, input, encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stdout, '')
    const file = JSON.parse(await readFile(join(home, '.katheryne', 'extract-codex.json'), 'utf8'))
    assert.deepEqual(file.items.map(item => item.title), ['找财务确认发票抬头', '周五要不要发版'])
    const [call] = await fake.calls()
    assert.equal(call.args[call.args.indexOf('-m') + 1], 'gpt-6-luna')

    // 下一次用户发消息时，prompt-submit hook 提醒这两条新事项
    const notice = spawnSync(process.execPath, [HOOK, 'prompt-submit'], { env, input: '{}', encoding: 'utf8' })
    assert.equal(JSON.parse(notice.stdout).systemMessage, 'Katheryne 新增 2 条：找财务确认发票抬头、周五要不要发版')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
