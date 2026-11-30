/**
 * 跨进程文件锁：用 O_EXCL 建锁文件，用完删掉。
 * 持锁进程崩了留下的锁，超过 staleMs 没更新就当作失效。
 */

import { mkdir, open, stat, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * @template T
 * @param {string} path 锁文件路径
 * @param {() => Promise<T>} fn
 * @param {{ waitMs?: number, staleMs?: number }} [options] waitMs=0 表示拿不到就立刻放弃
 * @returns {Promise<{ ok: true, value: T } | { ok: false }>}
 */
export async function withFileLock(path, fn, { waitMs = 10_000, staleMs = 10 * 60_000 } = {}) {
  await mkdir(dirname(path), { recursive: true })
  const deadline = Date.now() + waitMs
  let handle
  while (!handle) {
    try {
      handle = await open(path, 'wx')
      await handle.writeFile(String(process.pid))
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const info = await stat(path).catch(() => null)
      if (info && Date.now() - info.mtimeMs > staleMs) {
        await unlink(path).catch(() => {})
        continue
      }
      if (Date.now() >= deadline) return { ok: false }
      await sleep(100)
    }
  }
  try {
    return { ok: true, value: await fn() }
  } finally {
    await handle.close().catch(() => {})
    await unlink(path).catch(() => {})
  }
}
