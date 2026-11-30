/**
 * Host 侧的文件操作：
 * - 记账文件只读；
 * - 事件文件只追加（append-only）；
 * - Katheryne 自己的状态另存，不写进记账文件。
 */

import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 展开 ~ / ~/...；其它原样返回。 */
export function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/** 事件文件：<记账文件名去掉 .json>-events.jsonl。 */
export function eventsPathOf(ledgerPath) {
  return ledgerPath.replace(/\.json$/i, '') + '-events.jsonl'
}

/** 本地状态文件：按记账文件路径分文件，放在 $DSH_HOME/katheryne 下。 */
export function statePathOf(ledgerPath) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const hash = createHash('sha1').update(ledgerPath).digest('hex').slice(0, 16)
  return join(home, 'katheryne', `state-${hash}.json`)
}

/** 读记账文件；mtimeMs 用来判断「是不是刚改过、正在写」。 */
export async function readLedger(ledgerPath) {
  const info = await stat(ledgerPath)
  const text = await readFile(ledgerPath, 'utf8')
  return { text, mtimeMs: info.mtimeMs, size: info.size }
}

/**
 * 只追加一行 JSON。已有内容一个字节不动；如果最后没有换行，先补一个换行，
 * 避免把新事件粘到上一行后面。
 *
 * @param {string} filePath
 * @param {Record<string, unknown>} event
 */
export async function appendEventLine(filePath, event) {
  let prefix = ''
  try {
    const info = await stat(filePath)
    if (info.size > 0) {
      const handle = await open(filePath, 'r')
      try {
        const byte = Buffer.alloc(1)
        await handle.read(byte, 0, 1, info.size - 1)
        if (byte[0] !== 0x0a) prefix = '\n'
      } finally {
        await handle.close()
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await appendFile(filePath, `${prefix}${JSON.stringify(event)}\n`, { flag: 'a', encoding: 'utf8' })
}

/** 读本地状态；没有或坏了都返回 undefined（下次重新从第一次运行开始）。 */
export async function loadStateFile(path) {
  try {
    const text = await readFile(path, 'utf8')
    const value = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    return undefined
  }
}

/** 原子写本地状态（临时文件 + rename）。 */
export async function saveStateFile(path, state) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
}
