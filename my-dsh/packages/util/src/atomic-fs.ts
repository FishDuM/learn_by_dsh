/**
 * 原子文件写入、追加式 JSONL 日志恢复与 Gzip 压缩工具。
 */

import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

/**
 * 对目标目录执行尽力而为的 `fsync`，确保 `rename` 目录项持久化。
 * 部分容器文件系统或非 POSIX 平台不支持对目录描述符 fsync，因此安全忽略失败。
 */
async function syncDirectoryBestEffort(dirPath: string): Promise<void> {
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(dirPath, 'r')
    await handle.sync()
  } catch {
    // 目录 fsync 不受支持时静默降级
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * 原子写入文件：同目录创建临时文件 -> 写入并 `sync()` -> `rename` 原子替换 -> 目录 `fsync`。
 * 若中途出错，负责清理未完成的临时文件，绝不污染目标文件。
 */
export async function writeFileAtomic(
  targetPath: string,
  data: string | Uint8Array,
): Promise<string> {
  const absTarget = path.resolve(targetPath)
  const parentDir = path.dirname(absTarget)
  await fs.promises.mkdir(parentDir, { recursive: true })

  const tmpName = `.tmp-${process.pid}-${randomBytes(6).toString('hex')}.atomic`
  const tmpPath = path.join(parentDir, tmpName)
  const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)

  let handle: fs.promises.FileHandle | undefined
  let renamed = false
  try {
    handle = await fs.promises.open(tmpPath, 'wx', 0o644)
    await handle.writeFile(payload)
    await handle.sync()
    await handle.close()
    handle = undefined

    await fs.promises.rename(tmpPath, absTarget)
    renamed = true
    await syncDirectoryBestEffort(parentDir)
    return absTarget
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {})
    }
    if (!renamed) {
      await fs.promises.unlink(tmpPath).catch(() => {})
    }
  }
}

/**
 * 向 JSONL 文件追加一条以换行符结尾的 JSON 记录。
 */
export async function appendJsonlRecord(filePath: string, record: unknown): Promise<void> {
  const absPath = path.resolve(filePath)
  await fs.promises.mkdir(path.dirname(absPath), { recursive: true })
  const line = `${JSON.stringify(record)}\n`
  await fs.promises.appendFile(absPath, line, 'utf8')
}

export interface RecoverJsonlResult<T> {
  records: T[]
  droppedTailBytes: number
}

/**
 * 读取 JSONL 文件并自动恢复崩溃残留的“撕裂尾行”（torn tail）。
 *
 * 扫描时按字节记录每条合法记录结束偏移，遇到无法通过 `JSON.parse` 的损坏行即停止，
 * 原地截断其后所有字节并返回已恢复的记录数组及被丢弃字节数。
 */
export async function readAndRecoverJsonl<T = unknown>(
  filePath: string,
): Promise<RecoverJsonlResult<T>> {
  const absPath = path.resolve(filePath)
  let raw: Buffer
  try {
    raw = await fs.promises.readFile(absPath)
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err.code === 'ENOENT') {
      return { records: [], droppedTailBytes: 0 }
    }
    throw error
  }

  if (raw.length === 0) {
    return { records: [], droppedTailBytes: 0 }
  }

  const records: T[] = []
  let validEndOffset = 0
  let cursor = 0

  while (cursor < raw.length) {
    const nlIndex = raw.indexOf(0x0a, cursor) // '\n'
    const lineEnd = nlIndex === -1 ? raw.length : nlIndex + 1
    const lineSlice = nlIndex === -1 ? raw.subarray(cursor) : raw.subarray(cursor, nlIndex)
    const trimmed = lineSlice.toString('utf8').trim()

    if (trimmed.length === 0) {
      validEndOffset = lineEnd
      cursor = lineEnd
      continue
    }

    try {
      const parsed = JSON.parse(trimmed) as T
      records.push(parsed)
      validEndOffset = lineEnd
      cursor = lineEnd
    } catch {
      // 命中半截/损坏记录：截断该偏移之后的所有内容
      break
    }
  }

  const droppedTailBytes = raw.length - validEndOffset
  if (droppedTailBytes > 0) {
    const handle = await fs.promises.open(absPath, 'r+')
    try {
      await handle.truncate(validEndOffset)
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  return { records, droppedTailBytes }
}

/** 使用 Gzip 压缩缓冲区。 */
export async function gzipBuffer(buf: Uint8Array): Promise<Buffer> {
  const compressed = await gzipAsync(buf)
  return Buffer.isBuffer(compressed) ? compressed : Buffer.from(compressed)
}

/** 使用 Gunzip 解压缓冲区。 */
export async function gunzipBuffer(buf: Uint8Array): Promise<Buffer> {
  const decompressed = await gunzipAsync(buf)
  return Buffer.isBuffer(decompressed) ? decompressed : Buffer.from(decompressed)
}
