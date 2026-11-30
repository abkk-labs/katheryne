// Katheryne · Codex 版的 hook：会话开始时报一行清单，用户发消息时提醒新事项。
// 用法：node hook.js session-start | prompt-submit；Codex 从 stdin 传入事件 JSON（这里用不到）。

import { formatNewNotice } from '../../mcp/src/core.js'
import { KatheryneHost } from '../../mcp/src/host.js'
import { defaultStateDir } from '../../mcp/src/io.js'
import { summarize } from '../../mcp/src/summary.js'

const mode = process.argv[2]

async function main() {
  const host = new KatheryneHost({
    stateDir: defaultStateDir('codex'),
    ledgerPath: process.env.KATHERYNE_LEDGERS,
  })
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
