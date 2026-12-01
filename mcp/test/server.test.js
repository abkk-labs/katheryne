/**
 * 端到端：用 MCP 客户端连构建好的 server（codex 的产物），
 * HOME 指到临时目录，只读写临时目录。另测 Codex 的 hook 和自动发现记账文件。
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

import { KatheryneHost } from '../src/host.js'

// hook 从 stdin 读事件 JSON：照 Codex 的做法传进去并关掉 stdin
const run = async (command, args, { env, input = '{}' } = {}) => {
  const result = spawnSync(command, args, { env, input, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
  return { stdout: result.stdout }
}
const REPO = fileURLToPath(new URL('../../', import.meta.url))
const FIXTURES = join(REPO, 'spec/fixtures')
const BUILDS = {
  codex: join(REPO, 'codex/plugin/server/index.js'),
}
const HOOK = join(REPO, 'codex/plugin/hooks/katheryne-hook.js')

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'katheryne-home-'))
  await mkdir(join(home, '.katheryne'), { recursive: true })
  await copyFile(join(FIXTURES, 'ledger-1.json'), join(home, '.katheryne', 'work.json'))
  // 不是记账文件的 JSON（比如别的工具的旁路文件）要被跳过。
  await writeFile(join(home, '.katheryne', 'work-sync.json'), '{"offset":0}\n')
  return home
}

async function connect(build, home) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [build],
    env: { HOME: home, PATH: process.env.PATH, KATHERYNE_NOTIFY: 'false' },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'katheryne-test', version: '0.0.0' })
  await client.connect(transport)
  return client
}

const textOf = result => result.content.find(part => part.type === 'text')?.text ?? ''

for (const [hostId, build] of Object.entries(BUILDS)) {
  test(`${hostId}：工具、界面资源、动作、手动添加、回复`, async () => {
    const home = await makeHome()
    const client = await connect(build, home)
    try {
      const instructions = client.getInstructions()
      assert.match(instructions, /启动时的清单：Katheryne  要你定 2 · 要问 2 · 到时 1/)

      const { tools } = await client.listTools()
      const names = tools.map(tool => tool.name).sort()
      assert.deepEqual(names, ['katheryne_act', 'katheryne_add', 'katheryne_copy', 'katheryne_draft', 'katheryne_extract', 'katheryne_reply', 'katheryne_show', 'katheryne_state'])
      const show = tools.find(tool => tool.name === 'katheryne_show')
      assert.equal(show._meta.ui.resourceUri, 'ui://katheryne/panel.html')
      if (hostId === 'codex') {
        assert.deepEqual(show._meta['openai/ui'].entrypoints, [{ type: 'thread' }, { type: 'global' }])
      }
      assert.deepEqual(tools.find(tool => tool.name === 'katheryne_state')._meta.ui.visibility, ['app'])

      const resource = await client.readResource({ uri: 'ui://katheryne/panel.html' })
      const content = resource.contents[0]
      assert.equal(content.mimeType, 'text/html;profile=mcp-app')
      assert.match(content.text, /<script type="module">/)
      assert.doesNotMatch(content.text, /<!--APP-->/)

      const shown = await client.callTool({ name: 'katheryne_show', arguments: {} })
      assert.match(textOf(shown), /要你定 2 · 要问 2 · 到时 1/)
      assert.match(textOf(shown), /- D-1［要你定］下周发版要不要延期\n {2}可选：延期 \/ 照常；建议：照常，问题不大/)
      const view = shown.structuredContent.view
      assert.equal(view.groups.length, 1, '只认出 work.json 一份记账文件')
      assert.equal(view.groups[0].name, '记账对话')
      const source = view.groups[0].key

      const adopted = await client.callTool({ name: 'katheryne_act', arguments: { action: 'adopt', id: 'D-1' } })
      assert.match(textOf(adopted), /D-1 已按建议办完/)
      assert.match(textOf(adopted), /D-1 已按建议办完，记账对话下次同步时会看到/)
      const events = await readFile(join(home, '.katheryne', 'work-events.jsonl'), 'utf8')
      assert.match(events, /"id":"D-1","action":"done".*"note":"按建议：照常，问题不大"/)

      const again = await client.callTool({ name: 'katheryne_act', arguments: { action: 'adopt', id: 'D-1', source } })
      assert.match(textOf(again), /没办成：这一条已经标记过了/)

      const added = await client.callTool({ name: 'katheryne_add', arguments: { kind: 'later', title: '  月底  确认续费 ' } })
      assert.match(textOf(added), /已添加 L-1 到「我加的」：月底 确认续费/)
      const me = JSON.parse(await readFile(join(home, '.katheryne', 'me.json'), 'utf8'))
      assert.equal(me.owner, '我自己')
      assert.equal(me.items[0].status, 'open')

      const done = await client.callTool({ name: 'katheryne_act', arguments: { action: 'done', id: 'L-1', source: 'me' } })
      assert.match(textOf(done), /L-1 已完成/)
      const me2 = JSON.parse(await readFile(join(home, '.katheryne', 'me.json'), 'utf8'))
      assert.equal(me2.items[0].doneNote, '已完成')

      const reply = await client.callTool({ name: 'katheryne_reply', arguments: { id: 'Q-3', text: '我今天去问' } })
      assert.equal(textOf(reply), '已记下，记账对话下次同步时会看到')
      const replyEvent = JSON.parse((await readFile(join(home, '.katheryne', 'work-events.jsonl'), 'utf8')).trim().split('\n').at(-1))
      assert.equal(replyEvent.id, 'Q-3')
      assert.equal(replyEvent.action, 'reply')
      assert.equal(replyEvent.note, '我今天去问', 'note 是原话，不加「关于 …」前缀')
      const afterReply = await client.callTool({ name: 'katheryne_state', arguments: {} })
      assert.ok(afterReply.structuredContent.view.groups[0].open.ask.some(item => item.id === 'Q-3'), '回复不改状态')

      const state = await client.callTool({ name: 'katheryne_state', arguments: {} })
      assert.deepEqual(state.structuredContent.view.localMarked, ['D-1'])
      assert.equal(state.structuredContent.host, hostId)
    } finally {
      await client.close()
      await rm(home, { recursive: true, force: true })
    }
  })
}

test('codex hook：会话开始报一行；新事项只提醒一次', async () => {
  const home = await makeHome()
  const env = { HOME: home, PATH: process.env.PATH }
  try {
    const start = JSON.parse((await run(process.execPath, [HOOK, 'session-start'], { env })).stdout)
    assert.match(start.systemMessage, /^Katheryne  要你定 2 · 要问 2 · 到时 1/)
    assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart')
    assert.match(start.hookSpecificOutput.additionalContext, /D-1［要你定］下周发版要不要延期/)

    const quiet = (await run(process.execPath, [HOOK, 'prompt-submit'], { env })).stdout
    assert.equal(quiet, '', '没有新事项时不输出')

    await copyFile(join(FIXTURES, 'ledger-2.json'), join(home, '.katheryne', 'work.json'))
    const first = JSON.parse((await run(process.execPath, [HOOK, 'prompt-submit'], { env })).stdout)
    assert.equal(first.systemMessage, 'Katheryne 新事项（要问）：发给运营的补推通知　来自记账对话')
    assert.equal(first.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
    const second = (await run(process.execPath, [HOOK, 'prompt-submit'], { env })).stdout
    assert.equal(second, '', '同一条新事项只提醒一次')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('系统通知去重：多个进程共用记录，同一条只通知一次', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-notify-'))
  try {
    const ledger = join(dir, 'work.json')
    await copyFile(join(FIXTURES, 'ledger-1.json'), ledger)
    const options = { stateDir: join(dir, 'state'), ledgerPath: ledger, mePath: join(dir, 'me.json') }
    const a = new KatheryneHost(options)
    const b = new KatheryneHost(options)
    await a.refresh()
    await b.refresh()
    await copyFile(join(FIXTURES, 'ledger-2.json'), ledger)
    await a.refresh()
    await b.refresh()
    assert.deepEqual((await a.takeUnnotified()).map(item => item.id), ['Q-10'])
    assert.deepEqual(await b.takeUnnotified(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('me.json 读不懂时不覆盖', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-me-'))
  try {
    const mePath = join(dir, 'me.json')
    await writeFile(mePath, '{"items": [')
    const host = new KatheryneHost({ stateDir: join(dir, 'state'), ledgerDir: join(dir, 'none'), mePath })
    const result = await host.addManual('ask', '问一下')
    assert.equal(result.ok, false)
    assert.match(result.error, /读不懂/)
    assert.equal(await readFile(mePath, 'utf8'), '{"items": [')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('自动发现跳过别的宿主抽取的那份（各家只看自己抽的）', async () => {
  const { discoverLedgers } = await import('../src/io.js')
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-disc-'))
  try {
    for (const name of ['work.json', 'extract-claude-code.json', 'extract-dsh.json', 'extract-codex.json']) {
      await writeFile(join(dir, name), '{"items":[]}\n')
    }
    assert.deepEqual((await discoverLedgers(dir)).map(p => p.slice(dir.length + 1)), ['work.json'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
