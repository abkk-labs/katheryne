// Katheryne · Codex 版：插件里 MCP server 的入口。

import { execFile } from 'node:child_process'

import { createKatheryne } from '../../mcp/src/server.js'
import { cheapestModel, codexBinary, createCodexData, runCodexModel } from './codex-data.js'

export const VERSION = '0.2.0'

const env = process.env
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// 自动抽取自己跑的 codex exec 里不再抽取、不发通知（正常不会加载插件，这里再挡一层）。
const nested = env.KATHERYNE_NESTED === '1'

/** ownerSession 是 Codex 的会话 UUID 时，用 `codex queue` 把消息排进那个会话。 */
async function sendToOwner(source, message) {
  const thread = source.ownerSession
  if (!THREAD_ID.test(thread)) {
    return { sent: false, reason: `ownerSession 不是 Codex 会话（${thread}）` }
  }
  return new Promise(resolve => {
    execFile(
      codexBinary(env),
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
  version: VERSION,
  ledgerPath: env.KATHERYNE_LEDGERS,
  notify: !nested && env.KATHERYNE_NOTIFY !== 'false',
  toolMeta: { 'openai/ui': { entrypoints: [{ type: 'thread' }, { type: 'global' }] } },
  sendToOwner,
  extract: nested ? undefined : {
    data: createCodexData(env),
    model: {
      run: (prompt, options) => runCodexModel(prompt, { ...options, env }),
      defaultModel: async () => cheapestModel(env),
    },
  },
})

await katheryne.start()
