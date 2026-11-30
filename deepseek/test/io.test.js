/**
 * 文件层的测试：只写临时目录，不碰真实记账文件。
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  appendEventLine,
  eventsPathOf,
  expandHome,
  loadStateFile,
  meFilePath,
  readJsonFile,
  readLedger,
  saveStateFile,
  statePathOf,
  writeJsonFile,
} from '../src/io.js'

test('事件文件路径：去掉 .json，加 -events.jsonl', () => {
  assert.equal(eventsPathOf('/tmp/mond.json'), '/tmp/mond-events.jsonl')
  assert.equal(eventsPathOf('/tmp/mond'), '/tmp/mond-events.jsonl')
})

test('~ 展开', () => {
  assert.equal(expandHome('~'), homedir())
  assert.equal(expandHome('~/x/y.json'), join(homedir(), 'x/y.json'))
  assert.equal(expandHome('/abs/x.json'), '/abs/x.json')
})

test('appendEventLine 只追加，不改已有内容', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-io-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'events.jsonl')

  await writeFile(path, '{"id":"OLD","action":"done"}\n', 'utf8')
  const before = await readFile(path)
  await appendEventLine(path, { id: 'NEW', action: 'done', at: '2027-01-01T00:00:00.000Z' })
  const after = await readFile(path)

  assert.ok(after.subarray(0, before.length).equals(before), '已有内容必须原样保留')
  const lines = after.toString('utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  assert.deepEqual(JSON.parse(lines[0]), { id: 'OLD', action: 'done' })
  assert.deepEqual(JSON.parse(lines[1]), {
    id: 'NEW',
    action: 'done',
    at: '2027-01-01T00:00:00.000Z',
  })
})

test('appendEventLine 给没有换行的旧文件补一个换行', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-io-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'events.jsonl')

  await writeFile(path, '{"id":"OLD"}', 'utf8')
  await appendEventLine(path, { id: 'NEW', action: 'done' })
  const text = await readFile(path, 'utf8')
  assert.ok(text.startsWith('{"id":"OLD"}\n'))
  assert.equal(text.trim().split('\n').length, 2)
})

test('appendEventLine 文件不存在时创建', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-io-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'events.jsonl')

  await appendEventLine(path, { id: 'A', action: 'done' })
  assert.deepEqual(JSON.parse((await readFile(path, 'utf8')).trim()), { id: 'A', action: 'done' })
})

test('写事件失败时抛错（目标是个目录）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-io-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const asDirectory = join(dir, 'events.jsonl')
  await mkdir(asDirectory)

  await assert.rejects(() => appendEventLine(asDirectory, { id: 'A', action: 'done' }))
})

test('状态文件读写；坏状态当作没有', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-io-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(async () => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(dir, { recursive: true, force: true })
  })

  const one = statePathOf('/tmp/a/mond.json')
  const two = statePathOf('/tmp/b/mond.json')
  assert.ok(one.startsWith(join(dir, 'katheryne')))
  assert.notEqual(one, two)

  await saveStateFile(one, { version: 1, seen: ['A'] })
  assert.deepEqual(await loadStateFile(one), { version: 1, seen: ['A'] })

  await writeFile(one, '{坏', 'utf8')
  assert.equal(await loadStateFile(one), undefined)
})

test('readLedger 只读，返回内容和 mtime', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-io-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'ledger.json')
  const text = '{"items":[]}\n'
  await writeFile(path, text, 'utf8')

  const read = await readLedger(path)
  assert.equal(read.text, text)
  assert.ok(read.mtimeMs > 0)
  assert.equal(await readFile(path, 'utf8'), text)
})

test('me.json 固定路径 + 读写；不存在是 found:false，读不懂则抛错', async t => {
  assert.equal(meFilePath(), join(homedir(), '.katheryne', 'me.json'))

  const dir = await mkdtemp(join(tmpdir(), 'katheryne-io-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'nested', 'me.json')

  assert.deepEqual(await readJsonFile(path), { found: false, value: undefined })
  await writeJsonFile(path, { owner: '我自己', items: [] })
  assert.deepEqual(await readJsonFile(path), { found: true, value: { owner: '我自己', items: [] } })

  const broken = '{"owner":"我自己","items":[{"id":"Q-1"\n'
  await writeFile(path, broken, 'utf8')
  await assert.rejects(
    () => readJsonFile(path),
    error => {
      assert.equal(error.code, 'EBADJSON')
      assert.match(error.message, /读不懂/)
      return true
    },
  )
  assert.equal(await readFile(path, 'utf8'), broken, '读不懂时不能改文件')
})

test('writeJsonFile 先写临时文件再 rename；失败不留临时文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-io-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'me.json')

  await writeJsonFile(path, { owner: '我自己', items: [] })
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { owner: '我自己', items: [] })
  assert.deepEqual(await readdir(dir), ['me.json'])

  // 目标是个目录：rename 会失败；已经写好的临时文件要清掉。
  const blocked = join(dir, 'blocked.json')
  await mkdir(blocked)
  await assert.rejects(() => writeJsonFile(blocked, { items: [] }))
  const leftovers = (await readdir(dir)).filter(name => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})
