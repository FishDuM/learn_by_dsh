/**
 * 基于 `node:crypto` 的本地 AES-256-GCM 加密凭证存储（CredentialStore）。
 *
 * 安全要点：
 * - 口令通过 `scryptSync` + 随机盐派生 32 字节密钥，或直接传入 32 字节主密钥；
 * - 每次落盘生成全新 12 字节随机 IV 与 16 字节 GCM authTag；
 * - 采用临时文件原子替换并以 `0o600` 权限保存；
 * - 密文篡改或密钥错误均会触发 GCM 认证失败。
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

interface EncryptedEnvelope {
  readonly version: 1
  readonly alg: 'aes-256-gcm'
  readonly salt: string
  readonly iv: string
  readonly authTag: string
  readonly ciphertext: string
}

export interface CredentialStoreOptions {
  readonly filePath: string
  /** 字符串口令（经 scrypt 派生）或 32 字节原始密钥。 */
  readonly masterKey: string | Uint8Array
}

function deriveKey(masterKey: string | Uint8Array, salt: Buffer): Buffer {
  if (typeof masterKey === 'string') {
    return scryptSync(masterKey, salt, 32)
  }
  const buf = Buffer.from(masterKey)
  if (buf.length !== 32) {
    throw new Error(`AES-256-GCM 原始主密钥必须为 32 字节，当前为 ${buf.length} 字节`)
  }
  return buf
}

export class CredentialStore {
  readonly filePath: string
  private readonly masterKey: string | Uint8Array
  private readonly secrets = new Map<string, string>()

  constructor(options: CredentialStoreOptions) {
    this.filePath = path.resolve(options.filePath)
    this.masterKey = options.masterKey
  }

  set(provider: string, secret: string): void {
    if (provider.trim() === '') {
      throw new Error('Provider 名称不能为空')
    }
    this.secrets.set(provider, secret)
  }

  get(provider: string): string | undefined {
    return this.secrets.get(provider)
  }

  delete(provider: string): boolean {
    return this.secrets.delete(provider)
  }

  listProviders(): string[] {
    return Array.from(this.secrets.keys()).sort()
  }

  /**
   * 加密当前全部凭证并以 `0o600` 原子写入磁盘。
   */
  async save(): Promise<void> {
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const key = deriveKey(this.masterKey, salt)

    const plaintext = JSON.stringify(Object.fromEntries(this.secrets.entries()))
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const authTag = cipher.getAuthTag()

    const envelope: EncryptedEnvelope = {
      version: 1,
      alg: 'aes-256-gcm',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      ciphertext: encrypted.toString('base64'),
    }

    const dir = path.dirname(this.filePath)
    await fs.promises.mkdir(dir, { recursive: true })
    const tmpPath = path.join(dir, `.cred-${process.pid}-${randomBytes(6).toString('hex')}.tmp`)
    let handle: fs.promises.FileHandle | undefined
    let renamed = false
    try {
      handle = await fs.promises.open(tmpPath, 'wx', 0o600)
      await handle.writeFile(JSON.stringify(envelope, null, 2), 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      await fs.promises.rename(tmpPath, this.filePath)
      renamed = true
    } finally {
      if (handle !== undefined) await handle.close().catch(() => {})
      if (!renamed) await fs.promises.unlink(tmpPath).catch(() => {})
    }
  }

  /**
   * 从磁盘加载并校验解密凭证文件。若文件不存在则返回空存储。
   */
  async load(): Promise<void> {
    let raw: string
    try {
      raw = await fs.promises.readFile(this.filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.secrets.clear()
        return
      }
      throw err
    }

    const envelope = JSON.parse(raw) as EncryptedEnvelope
    if (envelope.version !== 1 || envelope.alg !== 'aes-256-gcm') {
      throw new Error('不支持的凭证信封格式')
    }

    const salt = Buffer.from(envelope.salt, 'base64')
    const iv = Buffer.from(envelope.iv, 'base64')
    const authTag = Buffer.from(envelope.authTag, 'base64')
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64')
    const key = deriveKey(this.masterKey, salt)

    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(authTag)
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    const parsed = JSON.parse(decrypted) as Record<string, unknown>

    this.secrets.clear()
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') {
        this.secrets.set(k, v)
      }
    }
  }
}
