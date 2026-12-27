import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PathBoundaryError,
  appendJsonlRecord,
  assertSafeWorkspacePath,
  computeHmacSha256Hex,
  createIncrementalSseParser,
  createNdjsonLineSplitter,
  gunzipBuffer,
  gzipBuffer,
  rawTcpHttpRequest,
  readAndRecoverJsonl,
  resolveSafeWorkspacePath,
  runCommandInProcessGroup,
  scrubParentEnv,
  sha256Hex,
  verifyHmacSha256ConstantTime,
  writeFileAtomic,
  type SseEvent,
} from './index.ts'

const tempDirs: string[] = []

function makeTempDir(prefix = 'my-dsh-util-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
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

describe('@my-dsh/util safe-path', () => {
  it('解析工作区内合法相对路径与尚不存在的新文件路径', () => {
    const root = makeTempDir('ws-')
    const existing = path.join(root, 'src', 'a.ts')
    fs.mkdirSync(path.dirname(existing), { recursive: true })
    fs.writeFileSync(existing, 'export const a = 1\n', 'utf8')

    expect(resolveSafeWorkspacePath(root, 'src/a.ts')).toBe(fs.realpathSync(existing))
    expect(assertSafeWorkspacePath(root, 'src/new/b.ts')).toBe(
      path.join(fs.realpathSync(root), 'src', 'new', 'b.ts'),
    )
  })

  it('拦截 ../ 目录穿越与兄弟前缀碰撞（/tmp/ws vs /tmp/ws2）', () => {
    const base = makeTempDir('prefix-')
    const ws = path.join(base, 'ws')
    const wsEvil = path.join(base, 'ws2')
    fs.mkdirSync(ws)
    fs.mkdirSync(wsEvil)
    const evilFile = path.join(wsEvil, 'secret.txt')
    fs.writeFileSync(evilFile, 'top-secret', 'utf8')

    expect(() => resolveSafeWorkspacePath(ws, '../ws2/secret.txt')).toThrow(PathBoundaryError)
    expect(() => resolveSafeWorkspacePath(ws, evilFile)).toThrow(PathBoundaryError)
  })

  it('拦截指向工作区外的符号链接逃逸（含未创建的子文件）', () => {
    const base = makeTempDir('symlink-')
    const ws = path.join(base, 'ws')
    const outside = path.join(base, 'outside')
    fs.mkdirSync(ws)
    fs.mkdirSync(outside)
    const linkPath = path.join(ws, 'escape')
    fs.symlinkSync(outside, linkPath)

    expect(() => resolveSafeWorkspacePath(ws, 'escape/new.txt')).toThrow(PathBoundaryError)
  })
})

describe('@my-dsh/util process-group', () => {
  it('scrubParentEnv 剥离敏感前缀并保留安全基线与显式 allowlist', () => {
    const cleaned = scrubParentEnv(
      {
        PATH: '/usr/bin:/bin',
        HOME: '/tmp/home',
        OPENAI_API_KEY: 'sk-openai-secret',
        DEEPSEEK_API_KEY: 'sk-ds-secret',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        GITHUB_TOKEN: 'ghp-secret',
        SAFE_CUSTOM: 'ok',
      },
      { allowlist: ['DEEPSEEK_API_KEY'] },
    )

    expect(cleaned['PATH']).toBe('/usr/bin:/bin')
    expect(cleaned['SAFE_CUSTOM']).toBe('ok')
    expect(cleaned['DEEPSEEK_API_KEY']).toBe('sk-ds-secret')
    expect(cleaned['OPENAI_API_KEY']).toBeUndefined()
    expect(cleaned['AWS_SECRET_ACCESS_KEY']).toBeUndefined()
    expect(cleaned['GITHUB_TOKEN']).toBeUndefined()
  })

  it('超时后终止整个进程组（包括子进程派生的孙子进程）', async () => {
    const dir = makeTempDir('pg-')
    const pidFile = path.join(dir, 'grandchild.pid')
    const script = [
      "import { spawn } from 'node:child_process'",
      "import * as fs from 'node:fs'",
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))`,
      'setTimeout(() => {}, 30000)',
    ].join('; ')

    const result = await runCommandInProcessGroup(process.execPath, ['--input-type=module', '-e', script], {
      timeoutMs: 400,
      gracePeriodMs: 150,
    })

    expect(result.timedOut).toBe(true)
    const grandchildPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10)
    expect(Number.isFinite(grandchildPid)).toBe(true)

    let alive = true
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      try {
        process.kill(grandchildPid, 0)
        await new Promise((r) => setTimeout(r, 40))
      } catch {
        alive = false
        break
      }
    }
    expect(alive).toBe(false)
  })

  it('超过 128KB 的 stdout 输出不会触发管道死锁且支持 maxOutputBytes 截断', async () => {
    const full = await runCommandInProcessGroup(
      process.execPath,
      ['-e', "process.stdout.write('X'.repeat(196608))"],
      { timeoutMs: 5000 },
    )
    expect(full.timedOut).toBe(false)
    expect(full.exitCode).toBe(0)
    expect(full.truncated).toBe(false)
    expect(full.stdout.length).toBe(196608)

    const capped = await runCommandInProcessGroup(
      process.execPath,
      ['-e', "process.stdout.write('Y'.repeat(196608))"],
      { timeoutMs: 5000, maxOutputBytes: 4096 },
    )
    expect(capped.truncated).toBe(true)
    expect(capped.stdout.length).toBe(4096)
  })

  it('支持通过 AbortSignal 取消正在运行的子进程', async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 150)
    const result = await runCommandInProcessGroup(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { signal: controller.signal, gracePeriodMs: 100 },
    )
    clearTimeout(timer)
    expect(result.aborted).toBe(true)
  })
})

describe('@my-dsh/util atomic-fs', () => {
  it('writeFileAtomic 原子写入且不遗留临时文件', async () => {
    const dir = makeTempDir('atomic-')
    const target = path.join(dir, 'nested', 'state.json')
    await writeFileAtomic(target, JSON.stringify({ step: 7, note: '原子写入' }))

    const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as { step: number; note: string }
    expect(parsed).toEqual({ step: 7, note: '原子写入' })
    const entries = fs.readdirSync(path.dirname(target))
    expect(entries).toEqual(['state.json'])
  })

  it('readAndRecoverJsonl 自动检测并截断崩溃残留的撕裂尾行', async () => {
    const dir = makeTempDir('jsonl-')
    const filePath = path.join(dir, 'wal.jsonl')
    await appendJsonlRecord(filePath, { id: 1, msg: 'alpha' })
    await appendJsonlRecord(filePath, { id: 2, msg: '中文记录' })
    const goodSize = fs.statSync(filePath).size
    const tornTail = Buffer.from('{"id":3,"msg":"broken', 'utf8')
    fs.appendFileSync(filePath, tornTail)

    const recovered = await readAndRecoverJsonl<{ id: number; msg: string }>(filePath)
    expect(recovered.records).toEqual([
      { id: 1, msg: 'alpha' },
      { id: 2, msg: '中文记录' },
    ])
    expect(recovered.droppedTailBytes).toBe(tornTail.length)
    expect(fs.statSync(filePath).size).toBe(goodSize)
  })

  it('gzipBuffer / gunzipBuffer 无损往返压缩', async () => {
    const original = Buffer.from('压缩往返测试-'.repeat(100), 'utf8')
    const compressed = await gzipBuffer(original)
    const restored = await gunzipBuffer(compressed)
    expect(compressed.length).toBeLessThan(original.length)
    expect(restored.equals(original)).toBe(true)
  })
})

describe('@my-dsh/util net-stream-crypto', () => {
  it('rawTcpHttpRequest 对真实本地服务正确解析 Content-Length 与 chunked 响应', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/fixed') {
        const body = Buffer.from('固定长度内容', 'utf8')
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': String(body.length),
        })
        res.end(body)
        return
      }
      if (req.url === '/chunked') {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Transfer-Encoding': 'chunked',
        })
        res.write('第一段-')
        res.end('第二段中文')
        return
      }
      res.writeHead(404, { 'Content-Length': '0' })
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address() as AddressInfo
      const fixedResp = await rawTcpHttpRequest({
        host: '127.0.0.1',
        port: addr.port,
        path: '/fixed',
      })
      expect(fixedResp.statusCode).toBe(200)
      expect(fixedResp.body.toString('utf8')).toBe('固定长度内容')

      const chunkedResp = await rawTcpHttpRequest({
        host: '127.0.0.1',
        port: addr.port,
        path: '/chunked',
      })
      expect(chunkedResp.statusCode).toBe(200)
      expect(chunkedResp.body.toString('utf8')).toBe('第一段-第二段中文')
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      )
    }
  })

  it('createIncrementalSseParser 正确处理按单字节切分的 3 字节中文字符', () => {
    const payload = Buffer.from(
      ': keepalive\r\n\r\n' +
        'id: 9\r\n' +
        'event: token\r\n' +
        'data: 你好\r\n' +
        'data: 世界\r\n\r\n' +
        'data: 结束\n\n',
      'utf8',
    )

    const events: SseEvent[] = []
    const parser = createIncrementalSseParser((evt) => events.push(evt))
    for (let i = 0; i < payload.length; i += 1) {
      parser.push(payload.subarray(i, i + 1))
    }
    parser.flush()

    expect(events).toEqual([
      { id: '9', event: 'token', data: '你好\n世界' },
      { data: '结束' },
    ])
  })

  it('createNdjsonLineSplitter 精确拆分跨分片 JSON 行并忽略空行', () => {
    const lines: string[] = []
    const splitter = createNdjsonLineSplitter((line) => lines.push(line))
    const raw = Buffer.from('{"id":1}\n\n{"id":2,"text":"你好"}\r\n{"id":3}', 'utf8')
    splitter.push(raw.subarray(0, 12))
    splitter.push(raw.subarray(12, 24))
    splitter.push(raw.subarray(24))
    splitter.flush()

    expect(lines).toEqual(['{"id":1}', '{"id":2,"text":"你好"}', '{"id":3}'])
  })

  it('sha256Hex 与 verifyHmacSha256ConstantTime 正确验签且长度不等不抛异常', () => {
    const body = Buffer.from('{"ok":true}', 'utf8')
    expect(sha256Hex(body)).toBe(createHash('sha256').update(body).digest('hex'))

    const secret = 'my-secret'
    const sig = computeHmacSha256Hex(secret, body)
    expect(verifyHmacSha256ConstantTime(secret, body, sig)).toBe(true)
    expect(verifyHmacSha256ConstantTime(secret, body, `sha256=${sig}`)).toBe(true)
    expect(verifyHmacSha256ConstantTime(secret, Buffer.from('{"ok":false}'), sig)).toBe(false)
    expect(verifyHmacSha256ConstantTime(secret, body, 'abcd')).toBe(false)
    expect(verifyHmacSha256ConstantTime(secret, body, 'not-hex!')).toBe(false)
  })
})
