// Katheryne · Codex 版的 hook。
// 用法：node hook.js session-start | prompt-submit | stop；Codex 从 stdin 传入事件 JSON。
// - session-start：报一行清单（Codex 没有给插件常驻一行的位置，用 hook 提示代替）；
// - prompt-submit：有新事项时提醒一次；
// - stop：这一轮回复结束后，项目开了自动抽取就整理当前对话（在后台跑，不挡对话）。

import { homedir } from 'node:os'
import { join } from 'node:path'

import { formatNewNotice } from '../../mcp/src/core.js'
import { ExtractLedger, ExtractSettings, Extractor, extractPathOf } from '../../mcp/src/extract.js'
import { KatheryneHost } from '../../mcp/src/host.js'
import { defaultStateDir } from '../../mcp/src/io.js'
import { summarize } from '../../mcp/src/summary.js'
import { cheapestModel, createCodexData, runCodexModel } from './codex-data.js'

const mode = process.argv[2]
const env = process.env
const stateDir = defaultStateDir('codex')
const ledgerDir = join(homedir(), '.katheryne')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function extractLedger() {
  return new ExtractLedger({ path: extractPathOf(ledgerDir, 'codex'), owner: 'Codex 自动抽取', stateDir })
}

/** Codex 把事件 JSON 从 stdin 传进来并关掉 stdin；调用方没关时最多等 3 秒。 */
async function readStdin() {
  if (process.stdin.isTTY) return {}
  const text = await new Promise(resolve => {
    let buffer = ''
    const timer = setTimeout(() => {
      process.stdin.pause()
      resolve(buffer)
    }, 3_000)
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { buffer += chunk })
    process.stdin.on('end', () => {
      clearTimeout(timer)
      resolve(buffer)
    })
  })
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

async function stop(event) {
  const threadId = event.session_id
  if (!threadId || !event.cwd) return null
  const settings = await new ExtractSettings(stateDir).load()
  if (!settings.projects[event.cwd]?.enabled) return null

  const data = createCodexData(env)
  // Stop 触发时这一轮可能还没写进对话历史，最多等 30 秒。
  if (event.turn_id) {
    for (let i = 0; i < 30; i += 1) {
      if (await data.turnSettled(threadId, event.turn_id).catch(() => false)) break
      await sleep(1_000)
    }
  }
  const extractor = new Extractor({
    stateDir,
    ledger: extractLedger(),
    data,
    model: {
      run: (prompt, options) => runCodexModel(prompt, { ...options, env }),
      defaultModel: async () => cheapestModel(env),
    },
  })
  await extractor.runThread(threadId)
  return null
}

async function main() {
  if (env.KATHERYNE_NESTED === '1') return null
  const event = await readStdin()
  if (mode === 'stop') return stop(event)

  const host = new KatheryneHost({ stateDir, ledgerPath: env.KATHERYNE_LEDGERS, ledgerDir, extractLedger: extractLedger() })
  const view = await host.refresh()

  if (mode === 'session-start') {
    if (!view.band.visible && !view.hasError) return null
    const line = [view.band.text, view.band.newText].filter(Boolean).join('　')
    await host.takeUnnotified('hook-notified')
    return {
      systemMessage: line || 'Katheryne 清单有读取错误',
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: `用户的 Katheryne 清单（需要用户本人处理的事，详情用 katheryne_show）：\n${summarize(view, { detail: false })}`,
      },
    }
  }

  if (mode === 'prompt-submit') {
    const pending = await host.takeUnnotified('hook-notified')
    if (pending.length === 0) return null
    const notice = formatNewNotice(pending)
    return {
      systemMessage: notice,
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: `${notice}。如果和用户当前的话题无关，不用主动展开；用户想看时调 katheryne_show。`,
      },
    }
  }

  return null
}

try {
  const output = await main()
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`)
} catch {
  // hook 出错不能挡住用户的对话。
}
