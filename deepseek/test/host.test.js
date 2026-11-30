/**
 * Host 半的集成测试：临时目录里的多份记账文件 + 假 sessionController + me.json。
 * 不碰 ~/.claude 或真实的 ~/.katheryne。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { KatheryneHost } from '../index.js'
import { eventsPathOf } from '../src/io.js'

const T0 = Date.parse('2027-01-15T08:00:00Z')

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
  process.env.DSH_HOME = join(dir, 'dsh-home')
  t.after(async () => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  })
  return fn(dir)
}

function makeHost(ctx, { ledgerPath, mePath, clock = () => T0, ...extra }) {
  const dir = dirname(mePath)
  return new KatheryneHost(ctx, {
    ledgerPath,
    mePath,
    extractPath: join(dir, 'extract-dsh.json'),
    extractSettingsPath: join(dir, 'extract-settings.json'),
    pollMs: 15_000,
    clock,
    ...extra,
  })
}

function groups(view) {
  return Array.isArray(view.groups) ? view.groups : []
}

function openIds(view, kind) {
  return groups(view).flatMap(group => group.open[kind]).map(item => item.id)
}

function doneIds(view) {
  return groups(view)
    .flatMap(group => group.done)
    .filter(item => item.status === 'done')
    .map(item => item.id)
}

function groupByName(view, name) {
  return groups(view).find(group => group.name === name)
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
  await withTemp(t, async dir => {
    const host = makeHost(makeCtx(), { ledgerPath: '', mePath: join(dir, 'me.json') })
    await host.refresh()
    assert.equal(host.view.configured, false)
    assert.equal(host.view.guidance, '先在插件配置里填记账文件路径')
    assert.equal(host.view.band.visible, false)
    assert.equal(host.view.groups.length, 0)
  })
})

test('读文件、点采纳建议、事件只追加、记账文件不变', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, LEDGER_ONE, 'utf8')
    const before = await readFile(ledgerPath)
    const host = makeHost(makeCtx(), { ledgerPath, mePath: join(dir, 'me.json') })

    await host.refresh()
    assert.equal(host.view.counts.ask, 1)
    assert.equal(host.view.counts.decide, 1)
    assert.equal(host.view.counts.later, 1)
    assert.equal(groupByName(host.view, '记账对话').key, ledgerPath)

    const response = await host.handleHttp(new Request('http://x/api/katheryne', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'action', source: ledgerPath, id: 'D-1', action: 'adopt' }),
    }))
    const data = await response.json()
    assert.equal(data.ok, true)
    assert.deepEqual(data.view.localMarked, ['D-1'])
    assert.deepEqual(openIds(data.view, 'decide'), [])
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
    const host = makeHost(makeCtx(controller), { ledgerPath, mePath: join(dir, 'me.json') })
    await host.refresh()

    const replied = await host.reply(ledgerPath, 'Q-1', '选 A 套')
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
    const fallback = await host.reply(ledgerPath, 'Q-1', '选 A 套')
    assert.equal(fallback.sent, false)
    assert.equal(fallback.reason, '记账文件里没写 ownerSession')
    assert.equal(fallback.message, '关于 Q-1（确认配色）：选 A 套')
  })
})

test('坏 JSON：刚改过不报错，超过 30 秒才报错', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, '{坏', 'utf8')
    await utimes(ledgerPath, new Date(T0), new Date(T0))
    const host = makeHost(makeCtx(), { ledgerPath, mePath: join(dir, 'me.json') })

    await host.refresh()
    assert.equal(groups(host.view)[0].writing, true)
    assert.equal(groups(host.view)[0].error, null)

    const old = new Date(T0 - 40_000)
    await utimes(ledgerPath, old, old)
    await host.refresh()
    assert.equal(groups(host.view)[0].writing, false)
    assert.equal(groups(host.view)[0].error.kind, 'parse')

    await writeFile(ledgerPath, LEDGER_ONE, 'utf8')
    await host.refresh()
    assert.equal(groups(host.view)[0].error, null)
    assert.equal(host.view.counts.ask, 1)
  })
})

test('事件写不进去：不标记、不隐藏这一条', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, LEDGER_ONE, 'utf8')
    await mkdir(eventsPathOf(ledgerPath))

    const host = makeHost(makeCtx(), { ledgerPath, mePath: join(dir, 'me.json') })
    await host.refresh()
    const result = await host.action(ledgerPath, 'Q-3', 'done', new AbortController().signal)
    assert.equal(result.ok, false)
    assert.match(result.error, /没写进记账文件/)
    assert.deepEqual(openIds(result.view, 'ask'), ['Q-3'])
    assert.deepEqual(result.view.localMarked, [])
  })
})

test('本地标记写状态文件，换一个 Host 实例还在', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, LEDGER_ONE, 'utf8')

    const first = makeHost(makeCtx(), { ledgerPath, mePath: join(dir, 'me.json') })
    await first.refresh()
    const done = await first.action(ledgerPath, 'Q-3', 'done', new AbortController().signal)
    assert.equal(done.ok, true)
    assert.deepEqual(done.view.localMarked, ['Q-3'])

    const second = makeHost(makeCtx(), { ledgerPath, mePath: join(dir, 'me.json') })
    await second.refresh()
    assert.deepEqual(second.view.localMarked, ['Q-3'])
    assert.deepEqual(openIds(second.view, 'ask'), [])
  })
})

test('两份记账文件：按 owner 分组，同编号各写各的事件', async t => {
  await withTemp(t, async dir => {
    const a = join(dir, 'a.json')
    const b = join(dir, 'b.json')
    await writeFile(a, JSON.stringify({
      owner: 'A 团队',
      items: [{ id: 'Q-1', kind: 'ask', title: 'A 的事', status: 'open' }],
    }), 'utf8')
    await writeFile(b, JSON.stringify({
      owner: 'B 团队',
      items: [
        { id: 'Q-1', kind: 'ask', title: 'B 的事', status: 'open' },
        { id: 'D-1', kind: 'decide', title: 'B 的决定', status: 'open' },
      ],
    }), 'utf8')

    const host = makeHost(makeCtx(), { ledgerPath: [a, b], mePath: join(dir, 'me.json') })
    await host.refresh()

    assert.deepEqual(groups(host.view).map(group => group.name), ['A 团队', 'B 团队'])
    assert.equal(host.view.counts.ask, 2)
    assert.equal(host.view.counts.decide, 1)
    const aGroup = groupByName(host.view, 'A 团队')
    const bGroup = groupByName(host.view, 'B 团队')
    assert.equal(aGroup.open.ask[0].uid.startsWith(`${a}::`), true)
    assert.equal(bGroup.open.ask[0].uid.startsWith(`${b}::`), true)

    const doneA = await host.action(a, 'Q-1', 'done', new AbortController().signal)
    assert.equal(doneA.ok, true)
    assert.deepEqual(doneA.view.localMarked, ['Q-1'])
    assert.equal(groupByName(doneA.view, 'A 团队').open.ask.length, 0)
    assert.equal(groupByName(doneA.view, 'B 团队').open.ask.length, 1)

    assert.equal((await readFile(join(dir, 'a-events.jsonl'), 'utf8')).trim().split('\n').length, 1)
    await assert.rejects(() => readFile(join(dir, 'b-events.jsonl'), 'utf8'), /ENOENT/)
  })
})

test('两份文件的新事项：按来源提醒，ackAll 清掉', async t => {
  await withTemp(t, async dir => {
    const a = join(dir, 'a.json')
    const b = join(dir, 'b.json')
    await writeFile(a, JSON.stringify({
      owner: 'A 团队',
      items: [{ id: 'Q-1', kind: 'ask', title: 'A 的事', status: 'open' }],
    }), 'utf8')
    await writeFile(b, JSON.stringify({
      owner: 'B 团队',
      items: [{ id: 'Q-1', kind: 'ask', title: 'B 的事', status: 'open' }],
    }), 'utf8')

    const host = makeHost(makeCtx(), { ledgerPath: [a, b], mePath: join(dir, 'me.json') })
    await host.refresh()
    assert.deepEqual(host.view.newItems, [])

    await writeFile(b, JSON.stringify({
      owner: 'B 团队',
      items: [
        { id: 'Q-1', kind: 'ask', title: 'B 的事', status: 'open' },
        { id: 'Q-2', kind: 'ask', title: 'B 的新事', status: 'open' },
      ],
    }), 'utf8')
    await host.refresh()
    assert.deepEqual(host.view.newItems, ['Q-2'])
    assert.equal(host.view.newItemUids[0].startsWith(`${b}::`), true)
    assert.equal(host.view.notice, 'Katheryne 新事项（要问）：B 的新事　来自B 团队')

    const acked = await host.action(undefined, undefined, 'ackAll')
    assert.equal(acked.ok, true)
    assert.deepEqual(acked.view.newItems, [])
  })
})

test('me.json 不存在：不报错、不显示空组；添加后出现「我加的」', async t => {
  await withTemp(t, async dir => {
    const mePath = join(dir, 'me.json')
    const host = makeHost(makeCtx(), { ledgerPath: [], mePath })
    await host.refresh()
    assert.equal(host.view.groups.length, 0)
    assert.equal(host.view.errors.length, 0)

    const added = await host.addManual('ask', '买牛奶')
    assert.equal(added.ok, true)
    assert.equal(added.id, 'Q-1')
    assert.deepEqual(host.view.newItems, [])
    const meGroup = groupByName(host.view, '我加的')
    assert.ok(meGroup)
    assert.equal(meGroup.manual, true)
    assert.equal(meGroup.open.ask[0].title, '买牛奶')

    const decide = await host.addManual('decide', '定一下')
    assert.equal(decide.id, 'D-1')
    const later = await host.addManual('later', '月底确认')
    assert.equal(later.id, 'L-1')
    const noReply = await host.reply('me', 'Q-1', '不用回复')
    assert.equal(noReply.ok, false)
    assert.equal(noReply.error, '手动加的和自动抽取的条目没有回复')

    const saved = JSON.parse(await readFile(mePath, 'utf8'))
    assert.equal(saved.owner, '我自己')
    assert.equal(saved.items[0].id, 'Q-1')
    assert.equal(saved.items[0].status, 'open')
    assert.ok(saved.items[0].since)
    assert.equal(saved.updatedAt, new Date(T0).toISOString())
  })
})

test('me.json 存在但没有条目：不显示空组、不报错', async t => {
  await withTemp(t, async dir => {
    const mePath = join(dir, 'me.json')
    await writeFile(mePath, JSON.stringify({ owner: '我自己', items: [] }), 'utf8')
    const host = makeHost(makeCtx(), { ledgerPath: [], mePath })
    await host.refresh()
    assert.equal(host.view.groups.length, 0)
    assert.equal(host.view.errors.length, 0)
  })
})

test('me.json 文件在但读不懂：添加失败、不覆盖原文件、面板提示稍后再试', async t => {
  await withTemp(t, async dir => {
    const mePath = join(dir, 'me.json')
    const broken = '{\n  "owner": "我自己",\n  "items": [\n    { "id": "Q-1", "kind": "ask", "title": "已有的事"\n'
    await writeFile(mePath, broken, 'utf8')
    const before = await readFile(mePath)
    const host = makeHost(makeCtx(), { ledgerPath: [], mePath })

    await host.refresh()
    assert.equal(host.view.hasError, true)
    const meGroup = groupByName(host.view, '我加的')
    assert.ok(meGroup)
    assert.match(meGroup.error.message, /读不懂/)

    const added = await host.addManual('ask', '买牛奶')
    assert.equal(added.ok, false)
    assert.match(added.error, /读不懂/)
    assert.match(added.error, /稍后再试/)
    assert.ok((await readFile(mePath)).equals(before), '读不懂时绝不能覆盖原文件')

    const marked = await host.action('me', 'Q-1', 'done')
    assert.equal(marked.ok, false)
    assert.match(marked.error, /读不懂/)
    assert.ok((await readFile(mePath)).equals(before), '读不懂时标记也不能写文件')

    // 修好以后照常能加，原条目还在。
    await writeFile(mePath, JSON.stringify({
      owner: '我自己',
      items: [{ id: 'Q-1', kind: 'ask', title: '已有的', status: 'open' }],
    }), 'utf8')
    await host.refresh()
    const fixed = await host.addManual('ask', '买牛奶')
    assert.equal(fixed.ok, true)
    assert.equal(fixed.id, 'Q-2')
    const saved = JSON.parse(await readFile(mePath, 'utf8'))
    assert.deepEqual(saved.items.map(item => item.id), ['Q-1', 'Q-2'])
  })
})

test('me.json 顶层不是对象：也当读不懂，不覆盖', async t => {
  await withTemp(t, async dir => {
    const mePath = join(dir, 'me.json')
    const odd = '["不是 me.json 的结构"]\n'
    await writeFile(mePath, odd, 'utf8')
    const host = makeHost(makeCtx(), { ledgerPath: [], mePath })

    await host.refresh()
    assert.equal(host.view.hasError, true)
    const added = await host.addManual('ask', '买牛奶')
    assert.equal(added.ok, false)
    assert.match(added.error, /读不懂/)
    assert.equal(await readFile(mePath, 'utf8'), odd)
  })
})

test('me.json 添加/完成/撤销/采纳建议直接改文件，不写事件', async t => {
  await withTemp(t, async dir => {
    const mePath = join(dir, 'me.json')
    const host = makeHost(makeCtx(), { ledgerPath: [], mePath })

    await host.addManual('ask', '买牛奶')
    await host.addManual('decide', '定一下')
    assert.equal(groupByName(host.view, '我加的').open.decide[0].id, 'D-1')

    const done = await host.action('me', 'Q-1', 'done')
    assert.equal(done.ok, true)
    assert.equal(done.manual, true)
    let saved = JSON.parse(await readFile(mePath, 'utf8'))
    assert.equal(saved.items[0].status, 'done')
    assert.equal(saved.items[0].doneNote, '已完成')
    assert.ok(saved.items[0].doneAt)
    assert.deepEqual(groupByName(host.view, '我加的').done.map(item => item.id), ['Q-1'])

    const undo = await host.action('me', 'Q-1', 'undo')
    assert.equal(undo.ok, true)
    saved = JSON.parse(await readFile(mePath, 'utf8'))
    assert.equal(saved.items[0].status, 'open')
    assert.equal(saved.items[0].doneAt, undefined)
    assert.equal(saved.items[0].doneNote, undefined)

    const dismissed = await host.action('me', 'Q-1', 'dismiss')
    assert.equal(dismissed.ok, true)
    saved = JSON.parse(await readFile(mePath, 'utf8'))
    assert.equal(saved.items[0].status, 'done')
    assert.equal(saved.items[0].doneNote, '已忽略')
    await host.action('me', 'Q-1', 'undo')

    // 给 D-1 加个建议，再采纳
    const raw = JSON.parse(await readFile(mePath, 'utf8'))
    raw.items[1].suggestion = '照常'
    await writeFile(mePath, JSON.stringify(raw, null, 2) + '\n', 'utf8')
    await host.refresh()
    const adopt = await host.action('me', 'D-1', 'adopt')
    assert.equal(adopt.ok, true)
    saved = JSON.parse(await readFile(mePath, 'utf8'))
    assert.equal(saved.items[1].status, 'done')
    assert.equal(saved.items[1].doneNote, '按建议：照常')
    await assert.rejects(() => readFile(join(dir, 'me-events.jsonl'), 'utf8'), /ENOENT/)
  })
})

test('me.json 写文件时删掉办完超过 7 天的条目', async t => {
  await withTemp(t, async dir => {
    const mePath = join(dir, 'me.json')
    const oldDone = new Date(T0 - 8 * 86400_000).toISOString()
    const recentDone = new Date(T0 - 2 * 86400_000).toISOString()
    await writeFile(mePath, JSON.stringify({
      owner: '我自己',
      items: [
        { id: 'Q-1', kind: 'ask', title: '老完成', status: 'done', doneAt: oldDone, doneNote: '已完成' },
        { id: 'Q-2', kind: 'ask', title: '新完成', status: 'done', doneAt: recentDone, doneNote: '已完成' },
        { id: 'Q-3', kind: 'ask', title: '还开着', status: 'open' },
      ],
    }), 'utf8')

    const host = makeHost(makeCtx(), { ledgerPath: [], mePath })
    await host.refresh()
    assert.equal(groupByName(host.view, '我加的').items.length, 3)

    await host.addManual('later', '新的一条')
    const saved = JSON.parse(await readFile(mePath, 'utf8'))
    assert.deepEqual(saved.items.map(item => item.id), ['Q-2', 'Q-3', 'L-1'])
  })
})

test('文件没有 owner 时组名用文件名；字符串和数组两种配置都认', async t => {
  await withTemp(t, async dir => {
    const a = join(dir, 'a.json')
    const b = join(dir, 'b.json')
    await writeFile(a, JSON.stringify({ items: [{ id: 'Q-1', kind: 'ask', title: 'A', status: 'open' }] }), 'utf8')
    await writeFile(b, JSON.stringify({ items: [{ id: 'D-1', kind: 'decide', title: 'B', status: 'open' }] }), 'utf8')

    const asString = makeHost(makeCtx(), { ledgerPath: a, mePath: join(dir, 'me.json') })
    await asString.refresh()
    assert.deepEqual(groups(asString.view).map(group => group.name), ['a.json'])

    const asArray = makeHost(makeCtx(), { ledgerPath: [a, b], mePath: join(dir, 'me.json') })
    await asArray.refresh()
    assert.deepEqual(groups(asArray.view).map(group => group.name), ['a.json', 'b.json'])
  })
})

// ---------- 第 2、3、8 节：回复事件、自动抽取、新事项提醒 ----------

test('回复：先写 reply 事件，没有 ownerSession 也算送到；不改状态', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, LEDGER_ONE, 'utf8')
    const before = await readFile(ledgerPath)
    const host = makeHost(makeCtx(), { ledgerPath, mePath: join(dir, 'me.json') })
    await host.refresh()

    const result = await host.reply(ledgerPath, 'Q-3', '他说周三前给')
    assert.equal(result.ok, true)
    assert.equal(result.sent, false)
    assert.equal(result.eventOnly, true)
    assert.equal(result.event.note, '他说周三前给')
    assert.equal(result.event.action, 'reply')
    assert.match(result.event.at, /^\d{4}-\d{2}-\d{2}T.*Z$/)
    assert.equal(result.owner, '记账对话')
    assert.equal(groupByName(host.view, '记账对话').open.ask.length, 1)

    const line = (await readFile(eventsPathOf(ledgerPath), 'utf8')).trim()
    assert.deepEqual(JSON.parse(line), {
      id: 'Q-3',
      action: 'reply',
      at: result.event.at,
      note: '他说周三前给',
    })
    assert.ok((await readFile(ledgerPath)).equals(before), '回复不改记账文件')
  })
})

test('回复：有 ownerSession 再直发一份，事件仍然只写一行', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, JSON.stringify({
      owner: '记账对话',
      ownerSession: 'session-owner',
      items: [{ id: 'Q-1', kind: 'ask', title: '确认配色', status: 'open' }],
    }), 'utf8')
    const prompts = []
    const host = makeHost(makeCtx({
      prompt: async request => { prompts.push(request) },
    }), { ledgerPath, mePath: join(dir, 'me.json') })

    const result = await host.reply(ledgerPath, 'Q-1', '选 A 套')
    assert.equal(result.ok, true)
    assert.equal(result.sent, true)
    assert.equal(result.eventOnly, false)
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].sessionId, 'session-owner')
    assert.equal(prompts[0].content[0].text, '关于 Q-1（确认配色）：选 A 套')
    const events = (await readFile(eventsPathOf(ledgerPath), 'utf8')).trim().split('\n')
    assert.equal(events.length, 1)
  })
})

test('回复：直发失败不再复制，事件已经写了就返回 eventOnly', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, JSON.stringify({
      owner: '记账对话',
      ownerSession: 'gone',
      items: [{ id: 'Q-1', kind: 'ask', title: '确认配色', status: 'open' }],
    }), 'utf8')
    const host = makeHost(makeCtx({
      prompt: async () => { throw new Error('session gone') },
    }), { ledgerPath, mePath: join(dir, 'me.json') })

    const result = await host.reply(ledgerPath, 'Q-1', '选 A 套')
    assert.equal(result.ok, true)
    assert.equal(result.sent, false)
    assert.equal(result.eventOnly, true)
    assert.match(result.reason, /session gone/)
    const events = (await readFile(eventsPathOf(ledgerPath), 'utf8')).trim().split('\n')
    assert.equal(events.length, 1)
  })
})

test('回复：事件写失败才返回失败和原文，不直发', async t => {
  await withTemp(t, async dir => {
    const ledgerPath = join(dir, 'mond.json')
    await writeFile(ledgerPath, JSON.stringify({
      owner: '记账对话',
      ownerSession: 'owner',
      items: [{ id: 'Q-1', kind: 'ask', title: '确认配色', status: 'open' }],
    }), 'utf8')
    await mkdir(eventsPathOf(ledgerPath))
    let called = false
    const host = makeHost(makeCtx({
      prompt: async () => { called = true },
    }), { ledgerPath, mePath: join(dir, 'me.json') })

    const result = await host.reply(ledgerPath, 'Q-1', '选 A 套')
    assert.equal(result.ok, false)
    assert.equal(result.error, '没写进记账文件，请重试')
    assert.equal(result.message, '关于 Q-1（确认配色）：选 A 套')
    assert.equal(result.owner, '记账对话')
    assert.equal(called, false)
  })
})

test('自动抽取文件：直接改文件、没有回复、新条目算新事项', async t => {
  await withTemp(t, async dir => {
    const extractPath = join(dir, 'extract-dsh.json')
    const before = JSON.stringify({
      owner: 'DeepSeek Harness 自动抽取',
      items: [{ id: 'Q-1', kind: 'ask', title: '找小王确认方案', status: 'open', since: '2027-01-15T08:00:00Z' }],
    }, null, 2) + '\n'
    await writeFile(extractPath, before, 'utf8')
    const host = makeHost(makeCtx(), { ledgerPath: '', mePath: join(dir, 'me.json') })
    await host.refresh()

    const group = groups(host.view).find(item => item.key === 'extract')
    assert.ok(group)
    assert.equal(group.extract, true)
    assert.equal(group.name, 'DeepSeek Harness 自动抽取')
    assert.equal(group.open.ask[0].canDraft, true)
    assert.equal(group.open.ask[0].canReply, false)

    const noReply = await host.reply('extract', 'Q-1', '不要回复')
    assert.equal(noReply.ok, false)
    assert.match(noReply.error, /没有回复/)

    const done = await host.action('extract', 'Q-1', 'done')
    assert.equal(done.ok, true)
    const saved = JSON.parse(await readFile(extractPath, 'utf8'))
    assert.equal(saved.owner, 'DeepSeek Harness 自动抽取')
    assert.equal(saved.items[0].status, 'done')
    assert.equal(saved.items[0].doneNote, '已完成')
    await assert.rejects(() => readFile(join(dir, 'extract-events.jsonl'), 'utf8'), /ENOENT/)

    const undo = await host.action('extract', 'Q-1', 'undo')
    assert.equal(undo.ok, true)
    assert.equal(JSON.parse(await readFile(extractPath, 'utf8')).items[0].status, 'open')
    assert.ok((await readFile(extractPath)).length > 0)
  })
})

test('自动抽取文件读不懂：动作失败、原文件一个字节不变', async t => {
  await withTemp(t, async dir => {
    const extractPath = join(dir, 'extract-dsh.json')
    const broken = '{"items":[{"id":"Q-1"\n'
    await writeFile(extractPath, broken, 'utf8')
    const before = await readFile(extractPath)
    const host = makeHost(makeCtx(), { ledgerPath: '', mePath: join(dir, 'me.json') })
    await host.refresh()
    assert.equal(host.view.hasError, true)
    const done = await host.action('extract', 'Q-1', 'done')
    assert.equal(done.ok, false)
    assert.match(done.error, /读不懂/)
    assert.ok((await readFile(extractPath)).equals(before))
  })
})

function fakeExtractServices(text) {
  let calls = 0
  let draft = false
  const records = [{ header: { id: 's1', cwd: '/tmp/katheryne-project', createdAt: T0 } }]
  const events = [
    {
      seq: 1,
      type: 'user/message',
      time: T0,
      data: { role: 'user', content: [{ type: 'text', text: '帮我看一下方案' }], source: { kind: 'user' } },
    },
    {
      seq: 2,
      type: 'assistant/message',
      time: T0 + 1,
      data: {
        message: { role: 'assistant', content: [{ type: 'text', text: '需要你找小王确认最终版本' }], source: { kind: 'model' } },
      },
    },
  ]
  const sessionQuery = {
    listSessions: async () => records,
    readSurface: async () => ({ events }),
    readTitleSnapshots: async () => [{ status: 'fulfilled', value: { title: { title: '修首页' } } }],
  }
  const llm = {
    listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek' }],
    listModels: async () => [
      { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
    ],
    stream: async function* () {
      calls += 1
      const output = draft ? '小王你好，方案已经改完，请你在周三前确认最终版本。' : text
      draft = false
      yield { type: 'text-delta', index: 0, text: output }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
    draftNext() { draft = true },
  }
  return { sessionQuery, llm, calls: () => calls }
}

test('自动抽取：按项目开关、用最便宜模型、写 extract-dsh.json 并算新事项', async t => {
  await withTemp(t, async dir => {
    const services = fakeExtractServices(JSON.stringify({
      items: [{
        kind: 'ask',
        title: '找小王确认最终版本',
        who: '小王',
        background: '方案已改完，等他确认',
        expect: '确认最终版本',
        links: ['https://example.com/doc'],
        msg: 'm2',
      }],
      resolved: [],
    }))
    const host = makeHost(makeCtx(), {
      ledgerPath: '',
      mePath: join(dir, 'me.json'),
      sessionQuery: services.sessionQuery,
      llm: services.llm,
    })
    host.currentSessionId = 's1'

    const before = await host.extractAction('/tmp/katheryne-project', 'enable')
    assert.equal(before.ok, true)
    assert.equal(host.view.extract.enabledCount, 1)
    const project = host.view.extract.projects[0]
    assert.equal(project.key, '/tmp/katheryne-project')
    assert.equal(project.enabled, true)

    const run = await host.runExtractProject('/tmp/katheryne-project')
    assert.equal(run.ok, true)
    assert.equal(run.added, 1)
    assert.equal(services.calls(), 1)
    assert.deepEqual(host.extractModel, { provider: 'deepseek-account', model: 'deepseek-flash' })

    const file = JSON.parse(await readFile(join(dir, 'extract-dsh.json'), 'utf8'))
    assert.equal(file.owner, 'DeepSeek Harness 自动抽取')
    assert.equal(file.items[0].id, 'Q-1')
    assert.equal(file.items[0].title, '找小王确认最终版本')
    assert.equal(file.items[0].project, 'katheryne-project')
    assert.equal(file.items[0].projectKey, '/tmp/katheryne-project')
    assert.equal(file.items[0].sessionId, 's1')
    assert.equal(file.items[0].sessionLabel, '修首页')
    assert.equal(file.items[0].sourceSeq, 2)
    assert.deepEqual(file.items[0].links, [{ url: 'https://example.com/doc', label: 'example.com' }])
    assert.equal(host.view.newItemUids.includes('extract::Q-1'), true)

    // 刚整理过，当前会话 30 秒内不重复花额度。
    await host.maybeAutoExtract()
    assert.equal(services.calls(), 1)

    services.llm.draftNext()
    const draft = await host.draftForward('extract', 'Q-1')
    assert.equal(draft.ok, true)
    assert.match(draft.text, /小王你好/)
    const drafted = JSON.parse(await readFile(join(dir, 'extract-dsh.json'), 'utf8'))
    assert.match(drafted.items[0].forward, /小王你好/)
    assert.equal(services.calls(), 2)
  })
})

test('自动抽取：没有 sessionQuery 时面板报错但不影响清单', async t => {
  await withTemp(t, async dir => {
    const host = makeHost(makeCtx(), { ledgerPath: '', mePath: join(dir, 'me.json') })
    await host.refresh()
    assert.match(host.view.extract.error, /sessionQuery/)
    assert.equal(host.view.hasError, false)
  })
})
