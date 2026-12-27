import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { computeHmacSha256Hex } from '../src/net-stream-crypto.ts'
import {
  parseSseChunksStarter,
  recoverJsonlStarter,
  resolveSafePathStarter,
  scrubEnvStarter,
  verifyHmacStarter,
  writeAtomicStarter,
} from './diag-toolkit.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starter-m01-m02-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('M01-M02 diag-toolkit starter (TDD)', () => {
  it('1. resolveSafePathStarter 应拒绝目录穿越与兄弟前缀碰撞', () => {
    const root = makeTempDir()
    const ws = path.join(root, 'app')
    const evil = path.join(root, 'app-evil')
    fs.mkdirSync(ws)
    fs.mkdirSync(evil)

    expect(resolveSafePathStarter(ws, 'notes/todo.md')).toBe(
      path.join(fs.realpathSync(ws), 'notes', 'todo.md'),
    )
    expect(() => resolveSafePathStarter(ws, '../app-evil/secret.txt')).toThrow()
  })

  it('2. scrubEnvStarter 应剔除敏感密钥前缀并保留 allowlist', () => {
    const env = scrubEnvStarter(
      { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-1', DEEPSEEK_API_KEY: 'sk-2' },
      ['DEEPSEEK_API_KEY'],
    )
    expect(env['PATH']).toBe('/usr/bin')
    expect(env['OPENAI_API_KEY']).toBeUndefined()
    expect(env['DEEPSEEK_API_KEY']).toBe('sk-2')
  })

  it('3. writeAtomicStarter 应原子写入文件且不残留临时文件', async () => {
    const dir = makeTempDir()
    const target = path.join(dir, 'config.json')
    await writeAtomicStarter(target, '{"ok":true}')
    expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":true}')
    expect(fs.readdirSync(dir)).toEqual(['config.json'])
  })

  it('4. recoverJsonlStarter 应截断损坏的撕裂尾行', async () => {
    const dir = makeTempDir()
    const file = path.join(dir, 'log.jsonl')
    fs.writeFileSync(file, '{"step":1}\n{"step":2,"msg":"half', 'utf8')
    const result = await recoverJsonlStarter<{ step: number }>(file)
    expect(result.records).toEqual([{ step: 1 }])
    expect(result.droppedTailBytes).toBeGreaterThan(0)
  })

  it('5. parseSseChunksStarter 应还原跨单字节分片的中文 SSE 数据', () => {
    const raw = Buffer.from('event: msg\ndata: 你好世界\n\n', 'utf8')
    const chunks = Array.from({ length: raw.length }, (_, i) => raw.subarray(i, i + 1))
    expect(parseSseChunksStarter(chunks)).toEqual([{ event: 'msg', data: '你好世界' }])
  })

  it('6. verifyHmacStarter 应支持 sha256= 前缀并在长度不等时返回 false', () => {
    const body = Buffer.from('payload', 'utf8')
    const sig = computeHmacSha256Hex('secret', body)
    expect(verifyHmacStarter('secret', body, `sha256=${sig}`)).toBe(true)
    expect(verifyHmacStarter('secret', body, 'short')).toBe(false)
  })
})
