/**
 * spec/fixtures 的验收：三步结果必须和 expected.json 一致。
 * 只读 fixtures，写只写临时目录。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { computeView, emptyState, parseLedger, planAction } from '../src/core.js'
import { appendEventLine } from '../src/io.js'

const FIXTURES = fileURLToPath(new URL('../../spec/fixtures/', import.meta.url))

function project(view) {
  return {
    firstRun: view.firstRun,
    open: {
      ask: view.groups.ask.map(item => item.id),
      decide: view.groups.decide.map(item => item.id),
      later: view.groups.later.map(item => item.id),
    },
    done: view.groups.done.filter(item => item.status === 'done').map(item => item.id),
    ignored: view.ignored.map(entry => entry.id),
    waitingDays: Object.fromEntries(
      view.groups.ask
        .filter(item => item.waitingDays > 0)
        .map(item => [item.id, item.waitingDays]),
    ),
    waitingWarn: view.groups.ask.filter(item => item.waitingWarn).map(item => item.id),
    band: view.band.text,
    adoptable: view.adoptable,
    newItems: view.newItems,
    notice: view.notice,
    localMarked: view.localMarked,
  }
}

function assertKeys(actual, expected, keys) {
  for (const key of keys) {
    assert.deepEqual(actual[key], expected[key], `字段 ${key} 不一致`)
  }
}

test('fixtures：首次读 → 采纳建议 → 再读 ledger-2', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'katheryne-acceptance-'))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const expected = JSON.parse(await readFile(join(FIXTURES, 'expected.json'), 'utf8'))
  const ledger1Path = join(FIXTURES, 'ledger-1.json')
  const ledger2Path = join(FIXTURES, 'ledger-2.json')
  const ledger1Bytes = await readFile(ledger1Path)
  const ledger2Bytes = await readFile(ledger2Path)
  const ledger1Hash = createHash('sha256').update(ledger1Bytes).digest('hex')
  const ledger2Hash = createHash('sha256').update(ledger2Bytes).digest('hex')

  const now = Date.parse(expected.now)
  const step1 = expected.steps[0]
  const step2 = expected.steps[1]
  const step3 = expected.steps[2]
  const tempLedger = join(temp, 'ledger.json')
  const tempEvents = join(temp, 'ledger-events.jsonl')
  const meta = { configured: true, ledgerPath: tempLedger }

  // ---- 第一步：第一次读 ledger-1，不提醒 ----
  const parsed1 = parseLedger(await readFile(ledger1Path, 'utf8'))
  let result = computeView({ parsed: parsed1, state: emptyState(), now, meta })
  let actual = project(result.view)
  assertKeys(actual, step1, [
    'firstRun', 'open', 'done', 'ignored', 'waitingDays',
    'waitingWarn', 'band', 'adoptable', 'newItems', 'notice',
  ])
  assert.equal(result.view.band.warn, true)
  assert.equal(result.view.band.oldest, 4)

  // ---- 第二步：点「采纳建议」，事件只追加一行 ----
  const plan = planAction({
    parsed: parsed1,
    state: result.state,
    now,
    id: step2.action.id,
    action: 'adopt',
  })
  assert.ok(plan.event, '采纳建议应该产生一条事件')
  assert.equal(plan.error, undefined)
  assert.deepEqual(
    { id: plan.event.id, action: plan.event.action, note: plan.event.note },
    step2.appendEvent,
  )
  assert.equal(plan.event.at, new Date(now).toISOString())

  await appendEventLine(tempEvents, plan.event)
  const eventLines = (await readFile(tempEvents, 'utf8')).trim().split('\n')
  assert.equal(eventLines.length, 1)
  assert.deepEqual(JSON.parse(eventLines[0]), plan.event)

  result = computeView({ parsed: parsed1, state: plan.state, now, meta })
  actual = project(result.view)
  assertKeys(actual, step2, ['open', 'localMarked'])
  assert.deepEqual(result.view.localMarked, ['D-1'])
  assert.equal(result.view.groups.done[0].id, 'D-1')
  assert.equal(result.view.groups.done[0].syncPending, true)
  assert.equal(result.view.groups.done[1].id, 'Q-9')

  // ---- 第三步：ledger-2 里 D-1 仍是 open，本地标记保留；Q-10 是新事项 ----
  const parsed2 = parseLedger(await readFile(ledger2Path, 'utf8'))
  result = computeView({ parsed: parsed2, state: result.state, now, meta })
  actual = project(result.view)
  assertKeys(actual, step3, ['open', 'newItems', 'notice', 'band'])
  assert.deepEqual(result.view.localMarked, ['D-1'])
  assert.equal(result.view.band.warn, true)

  // ---- 记账文件一个字节都没动 ----
  assert.equal(createHash('sha256').update(await readFile(ledger1Path)).digest('hex'), ledger1Hash)
  assert.equal(createHash('sha256').update(await readFile(ledger2Path)).digest('hex'), ledger2Hash)

  // 临时事件文件：只有刚才那一行
  assert.equal((await readFile(tempEvents, 'utf8')).trim().split('\n').length, 1)
})
