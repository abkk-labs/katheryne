/**
 * 规则层的边界测试：不碰真实记账文件。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DAY,
  classifyRead,
  computeView,
  emptyState,
  parseLedger,
  planAction,
} from '../src/core.js'

const T0 = Date.parse('2027-01-01T00:00:00Z')

function ledger(items, extra = {}) {
  return parseLedger({ ...extra, items })
}

function item(id, extra = {}) {
  return { id, kind: 'ask', title: id, status: 'open', ...extra }
}

test('没写 since：从第一次读到算起，之后不变', () => {
  const parsed = ledger([item('A')])
  const first = computeView({ parsed, state: emptyState(), now: T0 })
  assert.equal(first.view.groups.ask[0].waitingDays, 0)
  assert.equal(first.state.firstSeen.A, T0)

  const later = computeView({ parsed, state: first.state, now: T0 + 2 * DAY })
  assert.equal(later.view.groups.ask[0].waitingDays, 2)
  assert.equal(later.state.firstSeen.A, T0)
})

test('写了 createdAt：按 createdAt 算等待天数', () => {
  const parsed = ledger([item('A', { createdAt: '2027-01-01T00:00:00Z' })])
  const result = computeView({
    parsed,
    state: emptyState(),
    now: Date.parse('2027-01-03T00:00:00Z'),
  })
  assert.equal(result.view.groups.ask[0].waitingDays, 2)
})

test('第一次运行不提醒；之后新条目提醒一次，24 小时后过期', () => {
  const firstParsed = ledger([item('A')])
  const first = computeView({ parsed: firstParsed, state: emptyState(), now: T0 })
  assert.equal(first.view.firstRun, true)
  assert.deepEqual(first.view.newItems, [])
  assert.equal(first.view.notice, null)

  const secondParsed = ledger([item('A'), item('B')])
  const detected = computeView({ parsed: secondParsed, state: first.state, now: T0 })
  assert.deepEqual(detected.view.newItems, ['B'])
  assert.equal(detected.view.notice, 'Katheryne 新事项（要问）：B')
  assert.equal(detected.view.groups.ask[1].isNew, true)

  const beforeExpiry = computeView({
    parsed: secondParsed,
    state: detected.state,
    now: T0 + DAY - 1,
  })
  assert.deepEqual(beforeExpiry.view.newItems, ['B'])

  const expired = computeView({
    parsed: secondParsed,
    state: detected.state,
    now: T0 + DAY,
  })
  assert.deepEqual(expired.view.newItems, [])
  assert.equal(expired.view.notice, null)
})

test('点开/收起或知道了：ack 掉「新」标记', () => {
  const first = computeView({ parsed: ledger([item('A')]), state: emptyState(), now: T0 })
  const parsed = ledger([item('A'), item('B')])
  const detected = computeView({ parsed, state: first.state, now: T0 })
  assert.deepEqual(detected.view.newItems, ['B'])

  const ack = planAction({ parsed, state: detected.state, now: T0, id: 'B', action: 'ack' })
  const after = computeView({ parsed, state: ack.state, now: T0 })
  assert.deepEqual(after.view.newItems, [])
  assert.equal(after.view.notice, null)

  const ackAll = planAction({ parsed, state: detected.state, now: T0, action: 'ackAll' })
  const afterAll = computeView({ parsed, state: ackAll.state, now: T0 })
  assert.deepEqual(afterAll.view.newItems, [])
})

test('撤销后重新变成 open：不算新事项', () => {
  const parsed = ledger([item('A')])
  const first = computeView({ parsed, state: emptyState(), now: T0 })
  const done = planAction({ parsed, state: first.state, now: T0, id: 'A', action: 'done' })
  const closed = computeView({ parsed, state: done.state, now: T0 })
  assert.deepEqual(closed.view.groups.done.map(row => row.id), ['A'])

  const undo = planAction({
    parsed,
    state: closed.state,
    now: T0 + 1_000,
    id: 'A',
    action: 'undo',
  })
  assert.equal(undo.event.action, 'undo')
  const reopened = computeView({ parsed, state: undo.state, now: T0 + 1_000 })
  assert.deepEqual(reopened.view.groups.ask.map(row => row.id), ['A'])
  assert.deepEqual(reopened.view.newItems, [])
  assert.deepEqual(reopened.state.marks, {})
})

test('坏 JSON：30 秒内当正在写，超过 30 秒才报错', () => {
  assert.equal(classifyRead({ now: 10_000, mtimeMs: 1_000, failed: true }).mode, 'writing')
  assert.equal(classifyRead({ now: 30_000, mtimeMs: 1_000, failed: true }).mode, 'writing')
  assert.equal(classifyRead({ now: 31_001, mtimeMs: 1_000, failed: true }).mode, 'error')
  assert.equal(classifyRead({ now: 10_000, mtimeMs: undefined, failed: true }).mode, 'error')
  assert.equal(classifyRead({ now: 10_000, mtimeMs: 1_000, failed: false }).mode, 'ok')
})

test('全为 0 时横条不显示', () => {
  const parsed = ledger([
    item('A', { status: 'done', doneAt: '2027-01-01T00:00:00Z' }),
  ])
  const result = computeView({
    parsed,
    state: emptyState(),
    now: Date.parse('2027-01-02T00:00:00Z'),
  })
  assert.equal(result.view.band.visible, false)
  assert.equal(result.view.band.text, '')
  assert.equal(result.view.band.oldest, 0)
})

test('横条：只有要问时不写别的类别，最久等 0 天不写', () => {
  const parsed = ledger([item('A', { since: '2027-01-01T00:00:00Z' })])
  const result = computeView({ parsed, state: emptyState(), now: T0 })
  assert.equal(result.view.band.text, 'Katheryne  要问 1')

  const old = computeView({
    parsed,
    state: emptyState(),
    now: T0 + 4 * DAY,
  })
  assert.equal(old.view.band.text, 'Katheryne  要问 1  最久等 4 天')
  assert.equal(old.view.band.warn, true)
})

test('多条新事项合成一条提醒', () => {
  const first = computeView({ parsed: ledger([item('A')]), state: emptyState(), now: T0 })
  const parsed = ledger([item('A'), item('B'), item('C'), item('D'), item('E')])
  const result = computeView({ parsed, state: first.state, now: T0 })
  assert.deepEqual(result.view.newItems, ['B', 'C', 'D', 'E'])
  assert.equal(result.view.notice, 'Katheryne 新增 4 条：B、C、D…')
  assert.equal(result.view.band.newText, '新 4 条：B 等')
})

test('链接只留 http(s)，没写 label 用域名；缺的字段就是 undefined', () => {
  const parsed = ledger([
    item('A', {
      links: [
        { url: 'https://docs.example.com/x' },
        { label: '坏链接', url: 'javascript:alert(1)' },
        'https://a.example/y',
      ],
    }),
  ])
  assert.deepEqual(parsed.items[0].links, [
    { url: 'https://docs.example.com/x', label: 'docs.example.com' },
    { url: 'https://a.example/y', label: 'a.example' },
  ])
  assert.equal(parsed.items[0].who, undefined)
  assert.equal(parsed.items[0].background, undefined)
  assert.equal(parsed.items[0].expect, undefined)
})

test('记账文件变成 done 后，本地标记自动拿掉', () => {
  const parsed = ledger([item('A')])
  const first = computeView({ parsed, state: emptyState(), now: T0 })
  const done = planAction({ parsed, state: first.state, now: T0, id: 'A', action: 'done' })
  const marked = computeView({ parsed, state: done.state, now: T0 })
  assert.deepEqual(marked.view.localMarked, ['A'])

  const processed = ledger([item('A', { status: 'done', doneAt: '2027-01-01T01:00:00Z' })])
  const after = computeView({ parsed: processed, state: marked.state, now: T0 + 2 * 60 * 60 * 1000 })
  assert.deepEqual(after.view.localMarked, [])
  assert.equal(after.view.groups.done[0].syncPending, false)
  assert.equal(after.state.marks.A, undefined)
})

test('采纳建议的 note 最多 60 字', () => {
  const suggestion = '很长的建议'.repeat(20)
  const parsed = ledger([item('D', { kind: 'decide', suggestion })])
  const first = computeView({ parsed, state: emptyState(), now: T0 })
  const plan = planAction({
    parsed,
    state: first.state,
    now: T0,
    id: 'D',
    action: 'adopt',
  })
  assert.ok(plan.event)
  assert.ok(plan.event.note.startsWith('按建议：'))
  const tail = plan.event.note.slice('按建议：'.length)
  assert.equal(Array.from(tail).length, 61)
  assert.ok(tail.endsWith('…'))
})

test('已办完按办完时间倒序：本地标记也算', () => {
  const parsed = ledger([
    item('D1', { status: 'done', doneAt: '2027-01-01T01:00:00Z' }),
    item('D2', { status: 'done', doneAt: '2027-01-01T03:00:00Z' }),
    item('A'),
  ])
  const first = computeView({ parsed, state: emptyState(), now: T0 })
  const plan = planAction({
    parsed,
    state: first.state,
    now: Date.parse('2027-01-01T05:00:00Z'),
    id: 'A',
    action: 'done',
  })
  const result = computeView({
    parsed,
    state: plan.state,
    now: Date.parse('2027-01-01T06:00:00Z'),
  })
  assert.deepEqual(result.view.groups.done.map(row => row.id), ['A', 'D2', 'D1'])
})

test('认不出的条目整条忽略，但保留 id 方便排查', () => {
  const parsed = ledger([
    item('OK'),
    { id: 'X1', kind: 'other', title: '认不出类别', status: 'open' },
    { id: 'X2', kind: 'ask', status: 'open' },
    { kind: 'ask', title: '没有编号', status: 'open' },
  ])
  assert.deepEqual(parsed.items.map(row => row.id), ['OK'])
  assert.deepEqual(parsed.ignored, [
    { id: 'X1', reason: 'kind' },
    { id: 'X2', reason: 'title' },
    { reason: 'id' },
  ])
})
