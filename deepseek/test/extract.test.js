/**
 * 自动抽取纯规则测试：不碰真实会话，也不调用模型。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  EXTRACT_SYSTEM,
  cleanDraft,
  formatDraftPrompt,
  formatExtractPrompt,
  mergeExtraction,
  parseExtracted,
  rowsFromSurface,
} from '../src/extract.js'

const T0 = Date.parse('2027-02-01T00:00:00Z')

function event(seq, type, content, source = 'user') {
  return {
    seq,
    type,
    time: T0 + seq,
    data: type === 'assistant/message'
      ? { message: { role: 'assistant', content, source: { kind: 'model' } } }
      : { role: 'user', content, source: { kind: source } },
  }
}

test('rowsFromSurface：只取 user/assistant 的正文，按最新消息截断', () => {
  const events = [
    event(1, 'system/message', [{ type: 'text', text: '系统提示' }]),
    event(2, 'user/message', [{ type: 'text', text: '第一句' }]),
    event(3, 'assistant/message', [{ type: 'text', text: '回答一' }]),
    event(4, 'tool/result', [{ type: 'text', text: '工具结果' }]),
    event(5, 'user/message', [{ type: 'text', text: '<提醒>' }]),
    event(6, 'assistant/message', [
      { type: 'reasoning', text: '想一下' },
      { type: 'text', text: '回答二' },
    ]),
  ]
  const result = rowsFromSurface(events)
  assert.deepEqual(result.rows.map(row => [row.tag, row.role, row.text]), [
    ['m2', '用户', '第一句'],
    ['m3', 'AI', '回答一'],
    ['m6', 'AI', '回答二'],
  ])
  assert.equal(result.lastSeq, 6)
  assert.equal(result.lastAssistantSeq, 6)
})

test('rowsFromSurface：超出字数预算时优先保留最新消息', () => {
  const events = [
    event(1, 'user/message', [{ type: 'text', text: 'a'.repeat(80) }]),
    event(2, 'assistant/message', [{ type: 'text', text: 'b'.repeat(80) }]),
    event(3, 'user/message', [{ type: 'text', text: 'c'.repeat(80) }]),
  ]
  const result = rowsFromSurface(events, { maxChars: 170 })
  assert.deepEqual(result.rows.map(row => row.tag), ['m2', 'm3'])
})

test('parseExtracted：能从代码围栏里取出 JSON，坏 JSON 返回 undefined', () => {
  const parsed = parseExtracted('```json\n{"items":[{"kind":"ask","title":"回小王"}],"resolved":[]}\n```')
  assert.deepEqual(parsed.items, [{ kind: 'ask', title: '回小王' }])
  assert.deepEqual(parsed.resolved, [])
  assert.equal(parseExtracted('我不知道'), undefined)
  assert.equal(parseExtracted('{"items": ['), undefined)
})

test('mergeExtraction：加新条目、限长、去重、按项目、处理 resolved', () => {
  const existing = [
    { id: 'Q-1', kind: 'ask', title: '旧事', status: 'open', projectKey: '/p' },
    { id: 'D-1', kind: 'decide', title: '要定的事', status: 'open', projectKey: '/p' },
  ]
  const parsed = {
    items: [
      {
        kind: 'ask',
        title: '回小王：方案的三条意见已改完，请他在周三前确认一下最终版本',
        who: '小王',
        background: '背景'.repeat(80),
        expect: '确认最终版本',
        forward: '小王你好，方案已改完',
        links: ['https://example.com/doc', 'ftp://bad'],
        msg: 'm12',
      },
      { kind: 'ask', title: '旧事' },
      { kind: 'decide', title: '下周发版要不要延期', options: '延期 / 照常', suggestion: '照常' },
      { kind: 'later', title: '删旧环境', when: '12-03 后', why: '不可逆' },
      '不是对象',
    ],
    resolved: [{ id: 'D-1', note: '你选了照常' }],
  }
  const result = mergeExtraction({
    items: existing,
    parsed,
    now: T0,
    source: {
      project: '项目 A',
      projectKey: '/p',
      sessionId: 's1',
      sessionLabel: '修首页',
      seqOfTag: new Map([['m12', 12]]),
    },
  })
  assert.equal(result.added, 3)
  assert.equal(result.closed, 1)
  const done = result.items.find(item => item.id === 'D-1')
  assert.equal(done.status, 'done')
  assert.equal(done.doneNote, '你选了照常')
  assert.equal(done.doneAt, new Date(T0).toISOString())

  const ask = result.items.find(item => item.id === 'Q-2')
  assert.ok(ask)
  assert.ok(Array.from(ask.title).length <= 30)
  assert.ok(Array.from(ask.background).length <= 120)
  assert.equal(ask.project, '项目 A')
  assert.equal(ask.projectKey, '/p')
  assert.equal(ask.sessionId, 's1')
  assert.equal(ask.sessionLabel, '修首页')
  assert.equal(ask.sourceSeq, 12)
  assert.deepEqual(ask.links, [{ url: 'https://example.com/doc', label: 'example.com' }])
  assert.equal(ask.status, 'open')
  assert.equal(result.items.find(item => item.title === '旧事').id, 'Q-1')
  assert.ok(result.items.some(item => item.id === 'D-2' && item.kind === 'decide'))
  assert.ok(result.items.some(item => item.id === 'L-1' && item.kind === 'later'))
})

test('formatExtractPrompt 带上现有事项和会话名', () => {
  const prompt = formatExtractPrompt(
    [{ id: 'Q-1', title: '旧事', who: '小王', background: '背景' }],
    [{ tag: 'm2', role: '用户', text: '你好' }],
    '修首页',
  )
  assert.match(prompt, /Q-1 旧事；找谁：小王；背景：背景/)
  assert.match(prompt, /\[m2\] 用户：你好/)
  assert.match(prompt, /来自会话「修首页」/)
  assert.match(EXTRACT_SYSTEM, /只输出 JSON/)
})

test('起草转发的提示词和清洗', () => {
  const prompt = formatDraftPrompt({ title: '回小王', background: '方案', who: '小王', expect: '确认' })
  assert.match(prompt, /标题：回小王/)
  assert.match(prompt, /找谁：小王/)
  assert.equal(cleanDraft('```\n“小王你好”\n```'), '小王你好')
})
