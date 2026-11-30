/**
 * Host 半的集成测试：临时目录里的记账文件 + 假 sessionController。
 * 不碰 ~/.claude/kk-todo。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { KatheryneHost } from '../index.js'
import { eventsPathOf } from '../src/io.js'

function makeCtx(controller) {
  return {
    get(name) {
      return name === 'sessionController' ? controller : undefined
    },
  }
}

async function withTemp(t, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-host-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(async () => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  })
  return fn(dir)
}

const LEDGER_ONE = JSON.stringify({
  updatedAt: '2027-01-15T06:00:00Z',
  owner: '记账对话',
  items: [
    { id: 'Q-3', kind: 'ask', title: '找设计：确认首页配色', who: '设计', since: '2027-01-11T07:59:00Z', status: 'open' },
    { id: 'D-1', kind: 'decide', title: '下周发版要不要延期', options: '延期 / 照常', suggestion: '照常，问题不大', status: 'open' },
    { id: 'L-4', kind: 'later', title: '删除旧测试环境', when: '12-03 之后', why: '不可逆', status: 'open' },
  ],
})

test('没配置 ledgerPath：面板引导，横条不显示', async t => {
  await withTemp(t, async () => {
    const host = new KatheryneHost(makeCtx(), { ledgerPath: '', pollMs: 15_000 })
    await host.refresh()
    assert.equal(host.view.configured, false)
    assert.equal(host.view.guidance, '先在插件配置里填记账文件路径')
    assert.equal(host.view.band.visible, false)
    assert.equal(host.view.band.text, '')
  })
})

test('读文件、点采纳建议、事件只追加、记账文件不变', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, LEDGER_ONE, 'utf8')
    const before = await readFile(ledgerPath)
    const host = new KatheryneHost(makeCtx(), { ledgerPath, pollMs: 15_000 })

    await host.refresh()
    assert.equal(host.view.counts.ask, 1)
    assert.equal(host.view.counts.decide, 1)
    assert.equal(host.view.counts.later, 1)

    const response = await host.handleHttp(new Request('http://x/api/katheryne', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'action', id: 'D-1', action: 'adopt' }),
    }))
    const data = await response.json()
    assert.equal(data.ok, true)
    assert.deepEqual(data.view.localMarked, ['D-1'])
    assert.deepEqual(data.view.groups.decide.map(item => item.id), [])
    assert.equal(data.sent, false)
    assert.equal(data.sendError, '记账文件里没写 ownerSession')
    assert.equal(data.replyMessage, '关于 D-1（下周发版要不要延期）：我采纳建议——照常，问题不大')

    const eventText = await readFile(eventsPathOf(ledgerPath), 'utf8')
    assert.equal(eventText.trim().split('\n').length, 1)
    const event = JSON.parse(eventText.trim())
    assert.equal(event.id, 'D-1')
    assert.equal(event.action, 'done')
    assert.equal(event.note, '按建议：照常，问题不大')
    assert.match(event.at, /^\d{4}-\d{2}-\d{2}T.*Z$/)

    assert.equal(
      createHash('sha256').update(await readFile(ledgerPath)).digest('hex'),
      createHash('sha256').update(before).digest('hex'),
    )
  })
})

test('回复：有 ownerSession 就发给它，没有就返回原因', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    const withOwner = JSON.stringify({
      owner: '记账对话',
      ownerSession: 'sess-123',
      items: [{ id: 'Q-1', kind: 'ask', title: '确认配色', status: 'open' }],
    })
    await writeFile(ledgerPath, withOwner, 'utf8')

    const calls = []
    const controller = {
      async prompt(request) {
        calls.push(request)
        return { accepted: true }
      },
    }
    const host = new KatheryneHost(makeCtx(controller), { ledgerPath, pollMs: 15_000 })
    await host.refresh()

    const replied = await host.reply('Q-1', '选 A 套')
    assert.equal(replied.sent, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].sessionId, 'sess-123')
    assert.equal(calls[0].mode, 'queue')
    assert.deepEqual(calls[0].content, [{ type: 'text', text: '关于 Q-1（确认配色）：选 A 套' }])

    const noOwner = JSON.stringify({
      owner: '记账对话',
      items: [{ id: 'Q-1', kind: 'ask', title: '确认配色', status: 'open' }],
    })
    await writeFile(ledgerPath, noOwner, 'utf8')
    await host.refresh()
    const fallback = await host.reply('Q-1', '选 A 套')
    assert.equal(fallback.sent, false)
    assert.equal(fallback.reason, '记账文件里没写 ownerSession')
    assert.equal(fallback.message, '关于 Q-1（确认配色）：选 A 套')
  })
})

test('坏 JSON：刚改过不报错，超过 30 秒才报错', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, '{坏', 'utf8')
    const host = new KatheryneHost(makeCtx(), { ledgerPath, pollMs: 15_000 })

    await host.refresh()
    assert.equal(host.view.writing, true)
    assert.equal(host.view.error, null)

    const old = new Date(Date.now() - 40_000)
    await utimes(ledgerPath, old, old)
    await host.refresh()
    assert.equal(host.view.writing, false)
    assert.equal(host.view.error.kind, 'parse')

    await writeFile(ledgerPath, LEDGER_ONE, 'utf8')
    await host.refresh()
    assert.equal(host.view.error, null)
    assert.equal(host.view.counts.ask, 1)
  })
})

test('事件写不进去：不标记、不隐藏这一条', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, LEDGER_ONE, 'utf8')
    await mkdir(eventsPathOf(ledgerPath))

    const host = new KatheryneHost(makeCtx(), { ledgerPath, pollMs: 15_000 })
    await host.refresh()
    const result = await host.action('Q-3', 'done', new AbortController().signal)
    assert.equal(result.ok, false)
    assert.match(result.error, /没写进记账文件/)
    assert.deepEqual(result.view.groups.ask.map(item => item.id), ['Q-3'])
    assert.deepEqual(result.view.localMarked, [])
  })
})

test('本地标记写状态文件，换一个 Host 实例还在', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, LEDGER_ONE, 'utf8')

    const first = new KatheryneHost(makeCtx(), { ledgerPath, pollMs: 15_000 })
    await first.refresh()
    const done = await first.action('Q-3', 'done', new AbortController().signal)
    assert.equal(done.ok, true)
    assert.deepEqual(done.view.localMarked, ['Q-3'])

    const second = new KatheryneHost(makeCtx(), { ledgerPath, pollMs: 15_000 })
    await second.refresh()
    assert.deepEqual(second.view.localMarked, ['Q-3'])
    assert.deepEqual(second.view.groups.ask.map(item => item.id), [])
  })
})
