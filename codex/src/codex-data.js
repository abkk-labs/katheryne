// 读 Codex 自己的对话记录、调 Codex 的模型。只给自动抽取用（spec 第 8 节）。
//
// 对话记录：Codex（App 26.x / CLI 0.17x）把对话列表放在 $CODEX_HOME/state_<N>.sqlite 的 threads 表，
// 消息放在 thread_history_<N>.sqlite 的 thread_items 表（item_type 为 userMessage / agentMessage）。
// 只读打开，不改 Codex 的任何文件。表结构是 Codex 内部的，升级后可能变；读不到时整理失败并提示，不影响清单。
//
// 模型：用 `codex exec --ephemeral --ignore-user-config` 跑一次性请求，走用户自己的 Codex 登录和额度，
// 不留对话记录、不加载用户的插件和 hooks。

import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const APP_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
const FALLBACK_MODEL = 'gpt-6-luna'
const MODEL_TIMEOUT_MS = 180_000

export function codexHome(env = process.env) {
  return env.CODEX_HOME || join(homedir(), '.codex')
}

export function codexBinary(env = process.env) {
  if (env.KATHERYNE_CODEX_BIN) return env.KATHERYNE_CODEX_BIN
  if (env.CODEX_CLI_PATH && existsSync(env.CODEX_CLI_PATH)) return env.CODEX_CLI_PATH
  if (existsSync(APP_CODEX)) return APP_CODEX
  return 'codex'
}

/** 同名前缀里编号最大的数据库，比如 state_5.sqlite。 */
function latestDb(home, prefix) {
  let best
  let bestN = -1
  let names = []
  try {
    names = readdirSync(home)
  } catch {
    return undefined
  }
  for (const name of names) {
    const match = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`).exec(name)
    if (match && Number(match[1]) > bestN) {
      bestN = Number(match[1])
      best = join(home, name)
    }
  }
  return best
}

let sqliteModule
async function openReadOnly(path) {
  sqliteModule ??= await import('node:sqlite')
  return new sqliteModule.DatabaseSync(path, { readOnly: true })
}

async function withDb(path, fn) {
  if (!path) throw new Error('找不到 Codex 的对话数据库')
  const db = await openReadOnly(path)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/** 用户自己发起的对话：排除 codex exec 跑出来的（别的程序调用）和子代理。 */
const USER_THREAD = "archived = 0 AND source <> 'exec' AND source NOT LIKE '{%'"
const UPDATED_MS = 'COALESCE(updated_at_ms, updated_at * 1000)'

function messageText(type, raw) {
  let item
  try {
    item = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (type === 'userMessage') {
    const text = (Array.isArray(item.content) ? item.content : [])
      .filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n')
      .trim()
    // 系统注入的内容（AGENTS.md、提醒）不算对话
    if (!text || text.startsWith('<') || text.startsWith('# AGENTS.md')) return undefined
    return { role: 'user', text, id: item.id }
  }
  if (type === 'agentMessage') {
    if (item.phase === 'commentary') return undefined
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    return text ? { role: 'assistant', text, id: item.id } : undefined
  }
  return undefined
}

export function createCodexData(env = process.env) {
  const home = codexHome(env)
  const statePath = () => latestDb(home, 'state')
  const historyPath = () => latestDb(home, 'thread_history')

  return {
    /** 最近用过的项目（工作目录），给界面列开关。 */
    async listProjects(limit = 40) {
      return withDb(statePath(), db => db.prepare(
        `SELECT cwd, COUNT(*) AS threads, MAX(${UPDATED_MS}) AS updatedAtMs FROM threads WHERE ${USER_THREAD} GROUP BY cwd ORDER BY updatedAtMs DESC LIMIT ?`,
      ).all(limit).map(row => ({ cwd: row.cwd, threads: Number(row.threads), updatedAtMs: Number(row.updatedAtMs) })))
    },

    async listThreads(cwd, limit = 50) {
      return withDb(statePath(), db => db.prepare(
        `SELECT id, title, ${UPDATED_MS} AS updatedAtMs FROM threads WHERE cwd = ? AND ${USER_THREAD} ORDER BY updatedAtMs DESC LIMIT ?`,
      ).all(cwd, limit).map(row => ({ id: row.id, title: row.title ?? '', updatedAtMs: Number(row.updatedAtMs) })))
    },

    async threadInfo(threadId) {
      return withDb(statePath(), db => {
        const row = db.prepare(`SELECT id, cwd, title, ${UPDATED_MS} AS updatedAtMs FROM threads WHERE id = ? AND ${USER_THREAD}`).get(threadId)
        return row ? { id: row.id, cwd: row.cwd, title: row.title ?? '', updatedAtMs: Number(row.updatedAtMs) } : null
      })
    },

    /** 游标之后的用户和 AI 消息，按时间顺序；lastOrdinal 是这个对话目前最后一条记录的序号。 */
    async readMessages(threadId, afterOrdinal) {
      return withDb(historyPath(), db => {
        const last = db.prepare('SELECT MAX(rollout_ordinal) AS last FROM thread_items WHERE thread_id = ?').get(threadId)
        const lastOrdinal = last?.last == null ? -1 : Number(last.last)
        const rows = db.prepare(
          "SELECT item_type, item_json FROM thread_items WHERE thread_id = ? AND rollout_ordinal > ? AND item_type IN ('userMessage', 'agentMessage') ORDER BY rollout_ordinal",
        ).all(threadId, afterOrdinal)
          .map(row => messageText(row.item_type, row.item_json))
          .filter(Boolean)
        return { rows, lastOrdinal }
      })
    },

    /** 这一轮是否已经写进了历史（Stop hook 触发时历史可能还没落盘）。 */
    async turnSettled(threadId, turnId) {
      return withDb(historyPath(), db => {
        const turn = db.prepare('SELECT status, final_agent_item_id FROM thread_turns WHERE thread_id = ? AND turn_id = ?').get(threadId, turnId)
        if (!turn || turn.status !== 'completed') return false
        if (!turn.final_agent_item_id) return true
        const item = db.prepare('SELECT 1 AS ok FROM thread_items WHERE thread_id = ? AND item_id = ?').get(threadId, turn.final_agent_item_id)
        return Boolean(item)
      })
    },
  }
}

/**
 * 本机模型目录里最便宜的一档：列表里可见、说明里写着 affordable 的，取最新的一个。
 * 读不到目录时用 gpt-6-luna。
 */
export function cheapestModel(env = process.env) {
  try {
    const raw = JSON.parse(readFileSync(join(codexHome(env), 'models_cache.json'), 'utf8'))
    const models = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : []
    const cheap = models
      .filter(model => model?.visibility === 'list' && typeof model.slug === 'string')
      .filter(model => /affordable|cheap|mini|nano/i.test(`${model.description ?? ''} ${model.slug}`))
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
    return cheap[0]?.slug ?? FALLBACK_MODEL
  } catch {
    return FALLBACK_MODEL
  }
}

/**
 * 用 codex exec 跑一次模型。prompt 从 stdin 进，结果从 -o 文件读。
 * KATHERYNE_NESTED=1 让万一被加载的本插件 hook 和 server 什么都不做。
 */
export async function runCodexModel(prompt, { model, schema, env = process.env } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'katheryne-model-'))
  try {
    const out = join(dir, 'out.txt')
    const args = [
      'exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check',
      '-s', 'read-only', '--disable', 'hooks', '--color', 'never',
      '-m', model, '-c', 'model_reasoning_effort="low"', '-o', out,
    ]
    if (schema) {
      const schemaPath = join(dir, 'schema.json')
      await writeFile(schemaPath, JSON.stringify(schema))
      args.push('--output-schema', schemaPath)
    }
    args.push('-')
    await new Promise((resolve, reject) => {
      const child = execFile(codexBinary(env), args, {
        cwd: dir,
        env: { ...env, KATHERYNE_NESTED: '1' },
        timeout: MODEL_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      }, (error, _stdout, stderr) => {
        if (error) {
          const lines = String(stderr || error.message).split('\n').map(line => line.trim()).filter(line => line && !line.includes('PATH aliases'))
          reject(new Error(lines.slice(-2).join(' ') || error.message))
        } else {
          resolve()
        }
      })
      child.stdin.end(prompt)
    })
    return await readFile(out, 'utf8')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
