/**
 * spec/fixtures 验收：通过宿主层（KatheryneHost）走三步，结果必须和 expected.json 一致。
 * 只读 fixtures；记账文件复制到临时目录，校验它一个字节都没被改。
 */

import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { KatheryneHost } from '../src/host.js'

const FIXTURES = fileURLToPath(new URL('../../spec/fixtures/', import.meta.url))

function project(view) {
  const open = kind => view.groups.flatMap(group => group.open[kind]).map(item => item.id)
  const ask = view.groups.flatMap(group => group.open.ask)
  return {
    firstRun: view.firstRun,
    open: { ask: open('ask'), decide: open('decide'), later: open('later') },
    done: view.groups.flatMap(group => group.done).filter(item => item.status === 'done').map(item => item.id),
    ignored: view.ignored.map(entry => entry.id),
    waitingDays: Object.fromEntries(ask.filter(item => item.waitingDays >= 1).map(item => [item.id, item.waitingDays])),
    waitingWarn: ask.filter(item => item.waitingWarn).map(item => item.id),
    band: view.band.text,
    adoptable: view.adoptable,
    newItems: view.newItems,
    notice: view.notice,
    localMarked: view.localMarked,
  }
}

test('spec/fixtures 三步验收（宿主层）', async () => {
  const expected = JSON.parse(await readFile(join(FIXTURES, 'expected.json'), 'utf8'))
  const now = Date.parse(expected.now)
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-mcp-'))
  try {
    const ledger = join(dir, 'ledger.json')
    await copyFile(join(FIXTURES, 'ledger-1.json'), ledger)
    const host = new KatheryneHost({
      stateDir: join(dir, 'state'),
      ledgerPath: ledger,
      mePath: join(dir, 'me.json'),
      clock: () => now,
    })

    // 第一步：首次读 ledger-1
    const [step1, step2, step3] = expected.steps
    const got1 = project(await host.refresh())
    assert.equal(got1.firstRun, step1.firstRun)
    assert.deepEqual(got1.open, step1.open)
    assert.deepEqual(got1.done, step1.done)
    assert.deepEqual(got1.ignored, step1.ignored)
    assert.deepEqual(got1.waitingDays, step1.waitingDays)
    assert.deepEqual(got1.waitingWarn, step1.waitingWarn)
    assert.equal(got1.band, step1.band)
    assert.deepEqual(got1.adoptable, step1.adoptable)
    assert.deepEqual(got1.newItems, step1.newItems)
    assert.equal(got1.notice, step1.notice)

    // 第二步：采纳 D-1 的建议
    const before = await readFile(ledger)
    const result = await host.action(undefined, step2.action.id, 'adopt')
    assert.equal(result.ok, true)
    const { at: _at, ...event } = result.event
    assert.deepEqual(event, step2.appendEvent)
    const lines = (await readFile(join(dir, 'ledger-events.jsonl'), 'utf8')).trim().split('\n')
    assert.equal(lines.length, 1)
    assert.deepEqual({ ...JSON.parse(lines[0]), at: undefined }, { ...step2.appendEvent, at: undefined })
    const got2 = project(result.view)
    assert.deepEqual(got2.open, step2.open)
    assert.deepEqual(got2.localMarked, step2.localMarked)
    assert.deepEqual(await readFile(ledger), before, '记账文件不能被改')
    assert.equal(result.sent, false, '没写 ownerSession 时不发消息，带回原文')
    assert.match(result.replyMessage, /^关于 D-1（下周发版要不要延期）：我采纳建议——照常，问题不大$/)

    // 第三步：维护方写出 ledger-2
    await copyFile(join(FIXTURES, 'ledger-2.json'), ledger)
    const got3 = project(await host.refresh())
    assert.deepEqual(got3.open, step3.open)
    assert.deepEqual(got3.newItems, step3.newItems)
    assert.equal(got3.notice, step3.notice)
    assert.equal(got3.band, step3.band)
    assert.deepEqual(got3.localMarked, ['D-1'], '维护方还没处理事件，本地标记保留')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
