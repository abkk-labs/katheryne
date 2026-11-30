// Katheryne · Codex 版：插件里 MCP server 的入口。

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'

import { createKatheryne } from '../../mcp/src/server.js'

const env = process.env
const APP_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function codexBinary() {
  if (env.KATHERYNE_CODEX_BIN) return env.KATHERYNE_CODEX_BIN
  if (env.CODEX_CLI_PATH && existsSync(env.CODEX_CLI_PATH)) return env.CODEX_CLI_PATH
  if (existsSync(APP_CODEX)) return APP_CODEX
  return 'codex'
}

/** ownerSession 是 Codex 的会话 UUID 时，用 `codex queue` 把消息排进那个会话。 */
async function sendToOwner(source, message) {
  const thread = source.ownerSession
  if (!THREAD_ID.test(thread)) {
    return { sent: false, reason: `ownerSession 不是 Codex 会话（${thread}）` }
  }
  return new Promise(resolve => {
    execFile(
      codexBinary(),
      ['queue', '--thread', thread, '--message', message, '--resume'],
      { timeout: 30_000 },
      (error, _stdout, stderr) => {
        if (error) resolve({ sent: false, reason: (stderr || error.message).trim().split('\n').pop() })
        else resolve({ sent: true })
      },
    )
  })
}

const katheryne = createKatheryne({
  hostId: 'codex',
  hostName: 'Codex',
  version: '0.1.0',
  ledgerPath: env.KATHERYNE_LEDGERS,
  notify: env.KATHERYNE_NOTIFY !== 'false',
  toolMeta: { 'openai/ui': { entrypoints: [{ type: 'thread' }, { type: 'global' }] } },
  sendToOwner,
})

await katheryne.start()
