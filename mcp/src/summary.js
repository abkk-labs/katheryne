import { KIND_NAME } from './core.js'

/** 给模型看的文字版清单：每条一行，带来源和编号，动作要用。 */
export function summarize(view, { detail = true } = {}) {
  const lines = []
  lines.push(view.band.visible ? view.band.text : 'Katheryne  没有在等你处理的事')
  if (view.guidance) lines.push(view.guidance)
  for (const error of view.errors ?? []) lines.push(`⚠ ${error.message}`)
  for (const group of view.groups) {
    const open = [...group.open.ask, ...group.open.decide, ...group.open.later]
    if (open.length === 0 && !group.error) continue
    lines.push('')
    lines.push(`【${group.name}】source=${group.key}${group.stale ? '（超过 24 小时没更新，可能没在同步）' : ''}`)
    for (const kind of ['ask', 'decide', 'later']) {
      for (const item of group.open[kind]) {
        const tags = []
        if (item.isNew) tags.push('新')
        if (item.waitingDays >= 1 && kind === 'ask') tags.push(`已等 ${item.waitingDays} 天`)
        let line = `- ${item.id}［${KIND_NAME[kind]}］${item.title}${tags.length ? `（${tags.join('，')}）` : ''}`
        if (detail) {
          const extra = []
          if (item.who) extra.push(`找：${item.who}`)
          if (item.expect) extra.push(`要对方回：${item.expect}`)
          if (item.options) extra.push(`可选：${item.options}`)
          if (item.suggestion) extra.push(`建议：${item.suggestion}`)
          if (item.when) extra.push(`什么时候：${item.when}`)
          if (item.why) extra.push(`为什么要你点头：${item.why}`)
          if (extra.length) line += `\n  ${extra.join('；')}`
        }
        lines.push(line)
      }
    }
  }
  return lines.join('\n')
}
