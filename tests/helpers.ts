import { mock } from 'claude-code/testing'
import type { On } from 'claude-code'

export const NOW = 1_800_000_000_000
export const HOME = '/home/user'
export const PROJECTS = `${HOME}/.claude/projects`
// 例子：项目 acme 用一个外部记账文件
export const LEDGER_PROJECT = '/home/user/work/acme'
export const LEDGER_JSON = `${HOME}/.claude/katheryne/acme.json`
export const LEDGER_EVENTS = `${HOME}/.claude/katheryne/acme-events.jsonl`
export const LEDGER_SOURCES = { [LEDGER_PROJECT]: { mode: 'file', file: '.claude/katheryne/acme.json' } }

export const PANE = {
  plugin: 'katheryne',
  component: 'Pane',
  requestId: 'katheryne',
  props: {
    title: 'Katheryne',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

export type Fake = {
  files: Record<string, { text: string; mtimeMs: number }>
  dirs: Record<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number }[]>
  writes: { path: string; text: string }[]
  reads: string[]
  prompts: string[]
  toasts: string[]
  copies: string[]
  lists: string[]
  opens: { id: string; focus?: boolean }[]
  closes: string[]
  failWrite?: RegExp
  sends: { to: string; text: string }[]
  sendResult?: { isDelivered: boolean; reason?: string }
}

// 一个假的引擎底座：内存里的 store、时钟、文件系统和模型
export function setup(
  on: On,
  opts: { store?: Record<string, unknown>; ownStore?: Record<string, unknown>; root?: string; sessionId?: string; reply?: unknown; messages?: unknown[]; now?: number } = {},
) {
  if (opts.ownStore) {
    // 测试要读回 store 时用：一个看得见的内存 store
    const box = opts.ownStore
    on('store.get', (_, e) => ({ value: box[(e as { key: string }).key] }))
    on('store.set', (_, e) => {
      box[(e as { key: string }).key] = (e as { value: unknown }).value
      return { value: undefined }
    })
    on('store.delete', (_, e) => {
      delete box[(e as { key: string }).key]
      return { value: undefined }
    })
  } else mock.store(on, opts.store ?? {})
  const clock = mock.clock(on, { now: opts.now ?? NOW })
  mock.env(on, { HOME })
  const fake: Fake = { files: {}, dirs: { [PROJECTS]: [] }, writes: [], reads: [], prompts: [], toasts: [], copies: [], lists: [], sends: [], opens: [], closes: [] }

  on('session.id', () => ({ value: opts.sessionId ?? 'me' }))
  on('session.root', () => ({ value: opts.root ?? '/home/user/work/scratch' }))
  on('session.messages', () => ({ value: opts.messages ?? [] }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => {
    const a = e as { id: string; title?: string; focus?: boolean }
    fake.opens.push({ id: a.id, ...(a.focus ? { focus: true } : {}) })
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    const id = (e as { id: string }).id
    fake.closes.push(id)
    fake.opens = fake.opens.filter(o => o.id !== id)
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: fake.opens.map(o => ({ id: o.id, title: o.id, isShown: false, isFocused: false, isPlaced: true })) }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_, e) => {
    fake.toasts.push(String((e as { text?: unknown }).text ?? ''))
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))

  on('fs.stat', (_, e) => {
    const f = fake.files[e.path]
    if (!f) throw new Error('ENOENT')
    return { value: { kind: 'file', size: f.text.length, mtimeMs: f.mtimeMs, isLink: false } }
  })
  on('fs.read', (_, e) => {
    const f = fake.files[e.path]
    if (!f) throw new Error('ENOENT')
    fake.reads.push(e.path)
    return { value: f.text }
  })
  on('fs.write', (_, e) => {
    if (fake.failWrite?.test(e.path)) throw new Error('EACCES')
    fake.writes.push({ path: e.path, text: e.text })
    fake.files[e.path] = { text: e.text, mtimeMs: NOW }
    return { value: undefined }
  })
  on('session.send', (_, e) => {
    const x = e as { to: string; text: string }
    fake.sends.push({ to: x.to, text: x.text })
    return (fake.sendResult ?? { isDelivered: true }) as never
  })
  on('ui.copy', (_, e) => {
    fake.copies.push(String((e as { text?: unknown }).text ?? ''))
    return { value: { isCopied: true } }
  })
  on('fs.list', (_, e) => {
    fake.lists.push(e.path)
    const d = fake.dirs[e.path]
    if (!d) throw new Error('ENOENT')
    return { value: d.map(x => ({ ...x, isLink: false })) }
  })
  on('model.complete', (_, e) => {
    fake.prompts.push(e.prompt)
    return {
      value: {
        isAnswered: true,
        text: JSON.stringify(opts.reply ?? { items: [], resolved: [] }),
        usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }
  })
  return { clock, fake }
}
