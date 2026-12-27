/**
 * 网络底层、流式解码与密码学原语工具集。
 *
 * 包含：
 * 1. `rawTcpHttpRequest`: 基于裸 `node:net` socket 的 HTTP/1.1 请求客户端，
 *    支持 `Content-Length` 与 `Transfer-Encoding: chunked` 解码。
 * 2. `createIncrementalSseParser`: 使用 `TextDecoder('utf-8', { stream: true })`
 *    的增量 SSE 状态机，正确处理跨分片多字节 UTF-8 与 CRLF/LF 空行。
 * 3. `createNdjsonLineSplitter`: 严格的逐行 NDJSON 分帧器（用于 JSON-RPC over stdio）。
 * 4. `sha256Hex` / `computeHmacSha256Hex` / `verifyHmacSha256ConstantTime`:
 *    内容寻址哈希与常量时间 HMAC 验签（长度不等时安全返回 false 不抛异常）。
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import * as net from 'node:net'

export interface RawTcpHttpRequestOptions {
  host: string
  port: number
  method?: string
  path?: string
  headers?: Readonly<Record<string, string>>
  body?: string | Uint8Array
  timeoutMs?: number
}

export interface RawTcpHttpResponse {
  statusCode: number
  headers: Record<string, string>
  body: Buffer
}

function decodeChunkedBody(rawBody: Buffer): Buffer {
  const chunks: Buffer[] = []
  let offset = 0

  while (offset < rawBody.length) {
    const crlfIndex = rawBody.indexOf('\r\n', offset)
    if (crlfIndex === -1) {
      throw new Error('chunked 解码失败：缺少分块长度终止符 CRLF')
    }

    const sizeLine = rawBody.subarray(offset, crlfIndex).toString('ascii').trim()
    const sizeToken = (sizeLine.split(';', 1)[0] ?? '').trim()
    const chunkSize = Number.parseInt(sizeToken, 16)
    if (!Number.isFinite(chunkSize) || chunkSize < 0) {
      throw new Error(`chunked 解码失败：非法分块长度 "${sizeToken}"`)
    }

    offset = crlfIndex + 2
    if (chunkSize === 0) {
      break
    }
    if (offset + chunkSize > rawBody.length) {
      throw new Error('chunked 解码失败：响应体提前截断')
    }

    chunks.push(rawBody.subarray(offset, offset + chunkSize))
    offset += chunkSize

    if (rawBody.subarray(offset, offset + 2).toString('ascii') !== '\r\n') {
      throw new Error('chunked 解码失败：分块数据后缺少 CRLF')
    }
    offset += 2
  }

  return Buffer.concat(chunks)
}

/**
 * 使用裸 `node:net` TCP Socket 发送 HTTP/1.1 请求并解析响应（不依赖 `fetch`）。
 */
export function rawTcpHttpRequest(options: RawTcpHttpRequestOptions): Promise<RawTcpHttpResponse> {
  const method = (options.method ?? 'GET').toUpperCase()
  const rawPath = options.path ?? '/'
  const reqPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  const timeoutMs = options.timeoutMs ?? 5_000

  const bodyBuf =
    options.body === undefined
      ? undefined
      : typeof options.body === 'string'
        ? Buffer.from(options.body, 'utf8')
        : Buffer.from(options.body)

  const headerLines: string[] = [
    `${method} ${reqPath} HTTP/1.1`,
    `Host: ${options.host}:${options.port}`,
    'Connection: close',
  ]

  const extraHeaders = options.headers ?? {}
  let hasContentLength = false
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (k.toLowerCase() === 'content-length') {
      hasContentLength = true
    }
    headerLines.push(`${k}: ${v}`)
  }
  if (bodyBuf !== undefined && !hasContentLength) {
    headerLines.push(`Content-Length: ${bodyBuf.length}`)
  }

  const headBuf = Buffer.from(`${headerLines.join('\r\n')}\r\n\r\n`, 'ascii')
  const payload = bodyBuf !== undefined ? Buffer.concat([headBuf, bodyBuf]) : headBuf

  return new Promise<RawTcpHttpResponse>((resolve, reject) => {
    const received: Buffer[] = []
    let settled = false

    const socket = net.createConnection({ host: options.host, port: options.port })
    socket.setTimeout(timeoutMs)

    const fail = (err: Error): void => {
      if (settled) {
        return
      }
      settled = true
      socket.destroy()
      reject(err)
    }

    socket.on('connect', () => {
      socket.write(payload)
    })

    socket.on('data', (chunk: Buffer) => {
      received.push(chunk)
    })

    socket.on('timeout', () => {
      fail(new Error(`TCP HTTP 请求超时（${timeoutMs}ms）`))
    })

    socket.on('error', (err) => {
      fail(err)
    })

    socket.on('end', () => {
      if (settled) {
        return
      }
      settled = true
      try {
        const full = Buffer.concat(received)
        const sepIdx = full.indexOf('\r\n\r\n')
        if (sepIdx === -1) {
          throw new Error('HTTP 响应格式错误：未找到 CRLFCRLF 首部边界')
        }

        const headerText = full.subarray(0, sepIdx).toString('latin1')
        const rawBody = full.subarray(sepIdx + 4)
        const lines = headerText.split('\r\n')
        const statusLine = lines[0] ?? ''
        const statusParts = statusLine.split(' ')
        const codeStr = statusParts[1] ?? ''
        const statusCode = Number.parseInt(codeStr, 10)
        if (!Number.isFinite(statusCode)) {
          throw new Error(`HTTP 状态行解析失败: "${statusLine}"`)
        }

        const headers: Record<string, string> = {}
        for (let i = 1; i < lines.length; i += 1) {
          const line = lines[i] ?? ''
          const colonIdx = line.indexOf(':')
          if (colonIdx === -1) {
            continue
          }
          const name = line.slice(0, colonIdx).trim().toLowerCase()
          const value = line.slice(colonIdx + 1).trim()
          headers[name] = value
        }

        const transferEncoding = (headers['transfer-encoding'] ?? '').toLowerCase()
        let body: Buffer
        if (transferEncoding.includes('chunked')) {
          body = decodeChunkedBody(rawBody)
        } else if (headers['content-length'] !== undefined) {
          const expectedLen = Number.parseInt(headers['content-length'], 10)
          body = Number.isFinite(expectedLen) ? rawBody.subarray(0, expectedLen) : rawBody
        } else {
          body = rawBody
        }

        resolve({ statusCode, headers, body })
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  })
}

export interface SseEvent {
  data: string
  event?: string
  id?: string
}

export interface IncrementalSseParser {
  push(chunk: Uint8Array): void
  flush(): void
}

/**
 * 创建增量 UTF-8 + SSE 协议解析器。
 * 使用 `new TextDecoder('utf-8', { stream: true })` 跨分片缓存不完整多字节字符。
 */
export function createIncrementalSseParser(
  onEvent: (event: SseEvent) => void,
): IncrementalSseParser {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let currentEvent: string | undefined
  let currentId: string | undefined
  let dataLines: string[] = []

  const dispatch = (): void => {
    if (dataLines.length > 0) {
      const evt: SseEvent = { data: dataLines.join('\n') }
      if (currentEvent !== undefined) {
        evt.event = currentEvent
      }
      if (currentId !== undefined) {
        evt.id = currentId
      }
      onEvent(evt)
    }
    currentEvent = undefined
    currentId = undefined
    dataLines = []
  }

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      dispatch()
      return
    }
    if (line.startsWith(':')) {
      return
    }

    const colonIdx = line.indexOf(':')
    let field: string
    let value: string
    if (colonIdx === -1) {
      field = line
      value = ''
    } else {
      field = line.slice(0, colonIdx)
      value = line.slice(colonIdx + 1)
      if (value.startsWith(' ')) {
        value = value.slice(1)
      }
    }

    if (field === 'event') {
      currentEvent = value
    } else if (field === 'id') {
      currentId = value
    } else if (field === 'data') {
      dataLines.push(value)
    }
  }

  const drainLines = (): void => {
    while (true) {
      const nlIdx = buffer.indexOf('\n')
      if (nlIdx === -1) {
        break
      }
      const line = buffer.slice(0, nlIdx)
      buffer = buffer.slice(nlIdx + 1)
      processLine(line)
    }
  }

  return {
    push(chunk: Uint8Array): void {
      buffer += decoder.decode(chunk, { stream: true })
      drainLines()
    },
    flush(): void {
      buffer += decoder.decode()
      drainLines()
      if (buffer.length > 0) {
        processLine(buffer)
        buffer = ''
      }
      dispatch()
    },
  }
}

export interface NdjsonLineSplitter {
  push(chunk: Uint8Array | string): void
  flush(): void
}

/**
 * 创建严格逐行 NDJSON 分帧器，适合处理 stdio JSON-RPC 消息流。
 * 自动忽略空行并处理 CRLF 行尾。
 */
export function createNdjsonLineSplitter(
  onMessage: (line: string) => void,
): NdjsonLineSplitter {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''

  const emitLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.trim().length > 0) {
      onMessage(line)
    }
  }

  const drain = (): void => {
    while (true) {
      const nlIdx = buffer.indexOf('\n')
      if (nlIdx === -1) {
        break
      }
      const line = buffer.slice(0, nlIdx)
      buffer = buffer.slice(nlIdx + 1)
      emitLine(line)
    }
  }

  return {
    push(chunk: Uint8Array | string): void {
      if (typeof chunk === 'string') {
        buffer += chunk
      } else {
        buffer += decoder.decode(chunk, { stream: true })
      }
      drain()
    },
    flush(): void {
      buffer += decoder.decode()
      drain()
      if (buffer.length > 0) {
        emitLine(buffer)
        buffer = ''
      }
    },
  }
}

/** 计算 UTF-8 字符串或字节缓冲区的 SHA-256 小写十六进制摘要。 */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 使用密钥与原始请求体字节计算 HMAC-SHA256 小写十六进制签名。 */
export function computeHmacSha256Hex(secret: string | Uint8Array, rawBody: Uint8Array): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex')
}

/**
 * 以常量时间校验 HMAC-SHA256 签名（支持 `sha256=` 前缀）。
 * 注意：`crypto.timingSafeEqual` 在两个 Buffer 长度不同时直接抛错，
 * 因此必须先校验字节长度相等再比较，避免异常泄露或服务崩溃。
 */
export function verifyHmacSha256ConstantTime(
  secret: string | Uint8Array,
  rawBody: Uint8Array,
  signatureHeader: string,
): boolean {
  const expectedHex = computeHmacSha256Hex(secret, rawBody)
  let providedHex = signatureHeader.trim().toLowerCase()
  if (providedHex.startsWith('sha256=')) {
    providedHex = providedHex.slice('sha256='.length)
  }

  if (!/^[0-9a-f]+$/.test(providedHex)) {
    return false
  }

  const expectedBuf = Buffer.from(expectedHex, 'hex')
  const providedBuf = Buffer.from(providedHex, 'hex')
  if (expectedBuf.length !== providedBuf.length) {
    return false
  }

  return timingSafeEqual(expectedBuf, providedBuf)
}
