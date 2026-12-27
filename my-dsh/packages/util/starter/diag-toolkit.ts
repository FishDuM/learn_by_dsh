/**
 * M01-M02 综合大作业 TDD 起步骨架（Starter）。
 *
 * 请按照章节说明逐一完成以下 6 个核心函数的实现，
 * 然后运行 `pnpm test:starter` 验证全部测试通过。
 */

import type { SseEvent } from '../src/net-stream-crypto.ts'

/** 1. 安全路径解析：防御 ../ 穿越、前缀碰撞与符号链接逃逸。 */
export function resolveSafePathStarter(_workspaceRoot: string, _candidatePath: string): string {
  throw new Error('TODO: 请按 M01-M02 大作业章节完成实现')
}

/** 2. 环境变量脱敏：剔除敏感密钥前缀，保留安全基线与显式 allowlist。 */
export function scrubEnvStarter(
  _baseEnv: NodeJS.ProcessEnv,
  _allowlist: readonly string[] = [],
): Record<string, string> {
  throw new Error('TODO: 请按 M01-M02 大作业章节完成实现')
}

/** 3. 原子文件写入：同目录临时文件 -> fsync -> rename。 */
export async function writeAtomicStarter(
  _targetPath: string,
  _content: string,
): Promise<string> {
  throw new Error('TODO: 请按 M01-M02 大作业章节完成实现')
}

/** 4. JSONL 撕裂尾行恢复：解析合法记录并截断尾部损坏字节。 */
export async function recoverJsonlStarter<T = unknown>(
  _filePath: string,
): Promise<{ records: T[]; droppedTailBytes: number }> {
  throw new Error('TODO: 请按 M01-M02 大作业章节完成实现')
}

/** 5. 增量 SSE 解析：正确拼接跨分片截断的多字节 UTF-8 事件流。 */
export function parseSseChunksStarter(_chunks: readonly Uint8Array[]): SseEvent[] {
  throw new Error('TODO: 请按 M01-M02 大作业章节完成实现')
}

/** 6. 常量时间 HMAC-SHA256 验签：支持 sha256= 前缀，长度不等安全返回 false。 */
export function verifyHmacStarter(
  _secret: string,
  _rawBody: Uint8Array,
  _signatureHeader: string,
): boolean {
  throw new Error('TODO: 请按 M01-M02 大作业章节完成实现')
}
