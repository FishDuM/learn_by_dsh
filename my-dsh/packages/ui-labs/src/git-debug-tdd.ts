/**
 * Git 对象解析、调用栈定位与调试辅助（F06）。
 *
 * 内容：
 * 1. `parseGitObjectHeader`：解析 zlib 解压后的 Git 松散对象格式（`<type> <size>\0<body>`）；
 * 2. `readRealGitObject`：读取并解压真实仓库 `.git/objects/xx/yyyy...` 文件；
 * 3. `parseStackTraceFrames` / `findFirstUserFrame`：提取结构化调用栈帧并快速定位首个业务代码帧。
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inflate } from 'node:zlib'
import { promisify } from 'node:util'

const inflateAsync = promisify(inflate)

const VALID_GIT_OBJECT_TYPES = new Set<string>(['blob', 'tree', 'commit', 'tag'])
const SHA1_HEX_RE = /^[0-9a-f]{40}$/i

export type GitObjectType = 'blob' | 'tree' | 'commit' | 'tag'

export interface ParsedGitObject {
  readonly type: GitObjectType
  readonly size: number
  readonly body: Buffer
}

/**
 * 解析解压后的 Git 对象字节流。
 * 格式契约：`<type> <size>\0<body>`，其中 `size` 为 `body` 的精确字节长度。
 */
export function parseGitObjectHeader(decompressedBytes: Uint8Array | Buffer): ParsedGitObject {
  const buffer = Buffer.isBuffer(decompressedBytes)
    ? decompressedBytes
    : Buffer.from(decompressedBytes)

  const nullIndex = buffer.indexOf(0)
  if (nullIndex === -1) {
    throw new Error('无效的 Git 对象：缺少头部 NUL 分隔符')
  }

  const header = buffer.subarray(0, nullIndex).toString('utf8')
  const spaceIndex = header.indexOf(' ')
  if (spaceIndex === -1) {
    throw new Error(`无效的 Git 对象头: "${header}"`)
  }

  const rawType = header.slice(0, spaceIndex)
  const rawSize = header.slice(spaceIndex + 1)

  if (!VALID_GIT_OBJECT_TYPES.has(rawType)) {
    throw new Error(`不支持的 Git 对象类型: "${rawType}"`)
  }

  if (!/^\d+$/u.test(rawSize)) {
    throw new Error(`无效的 Git 对象长度: "${rawSize}"`)
  }

  const size = Number(rawSize)
  const body = buffer.subarray(nullIndex + 1)

  if (body.byteLength !== size) {
    throw new Error(
      `Git 对象长度不匹配：头部声明 ${size} 字节，实际载荷为 ${body.byteLength} 字节`,
    )
  }

  return {
    type: rawType as GitObjectType,
    size,
    body,
  }
}

/**
 * 从真实 Git 仓库目录读取指定 SHA-1 的松散对象，并使用 `node:zlib` 解压解析。
 */
export async function readRealGitObject(repoDir: string, sha: string): Promise<ParsedGitObject> {
  const normalizedSha = sha.trim().toLowerCase()
  if (!SHA1_HEX_RE.test(normalizedSha)) {
    throw new Error(`无效的 Git 对象 SHA-1: "${sha}"`)
  }

  const dirPrefix = normalizedSha.slice(0, 2)
  const fileName = normalizedSha.slice(2)
  const objectPath = join(repoDir, '.git', 'objects', dirPrefix, fileName)

  const compressed = await readFile(objectPath)
  const decompressed = await inflateAsync(compressed)
  return parseGitObjectHeader(decompressed)
}

export interface StackFrame {
  readonly fn: string
  readonly file: string
  readonly line: number
  readonly col: number
  readonly isUserCode: boolean
  readonly raw: string
}

const FRAME_WITH_FN_RE = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+?):(\d+):(\d+)\)\s*$/u
const FRAME_ANON_RE = /^\s*at\s+(?:async\s+)?(.+?):(\d+):(\d+)\s*$/u

function isUserCodeFile(file: string): boolean {
  const normalized = file.replace(/\\/gu, '/')
  if (normalized.startsWith('node:') || normalized.startsWith('internal/')) {
    return false
  }
  if (normalized.includes('/node_modules/') || normalized.startsWith('node_modules/')) {
    return false
  }
  return true
}

/**
 * 解析 V8 / Node.js 风格调用栈文本为结构化帧列表。
 */
export function parseStackTraceFrames(stackText: string): StackFrame[] {
  const frames: StackFrame[] = []
  const lines = stackText.split(/\r?\n/u)

  for (const rawLine of lines) {
    const withFn = FRAME_WITH_FN_RE.exec(rawLine)
    if (withFn) {
      const fn = (withFn[1] ?? '<anonymous>').trim()
      const file = (withFn[2] ?? '').trim()
      const line = Number(withFn[3])
      const col = Number(withFn[4])
      frames.push({
        fn,
        file,
        line,
        col,
        isUserCode: isUserCodeFile(file),
        raw: rawLine.trim(),
      })
      continue
    }

    const anon = FRAME_ANON_RE.exec(rawLine)
    if (anon) {
      const file = (anon[1] ?? '').trim()
      const line = Number(anon[2])
      const col = Number(anon[3])
      frames.push({
        fn: '<anonymous>',
        file,
        line,
        col,
        isUserCode: isUserCodeFile(file),
        raw: rawLine.trim(),
      })
    }
  }

  return frames
}

/**
 * 从调用栈文本或已解析帧列表中定位第一个属于用户业务代码的栈帧。
 */
export function findFirstUserFrame(
  stackTextOrFrames: string | readonly StackFrame[],
): StackFrame | null {
  const frames =
    typeof stackTextOrFrames === 'string'
      ? parseStackTraceFrames(stackTextOrFrames)
      : stackTextOrFrames
  return frames.find((frame) => frame.isUserCode) ?? null
}
