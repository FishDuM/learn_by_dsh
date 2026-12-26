/**
 * 阶段 2 大作业模块：仿 dsh 的相邻版本无损迁移器（v0 -> v1）
 *
 * 对应 dsh 源码：packages/session/session-format-v2-to-v3/ 与 docs/architecture.zh.md#会话日志
 *
 * Schema 版本演进说明：
 * - v0 格式（`<sessionId>.jsonl`）：早期简化格式，无统一 `_header`，无连续 `seq`，
 *   可能只有 `{ role, text }` 或缺乏 `surfaceOp` 标记的 `{ type, data }` 行。
 * - v1 格式（`<sessionId>.v1.jsonl`）：规范事件溯源格式，首行为带 `formatVersion: 1`
 *   和 `migratedFrom` 的 `_header`，后续每行携带严格连续的 `seq`、合法 `time` 以及
 *   对消息事件补齐的 `surfaceOp: { op: 'append' }`。
 *
 * 核心安全原则：
 * 1. 旧格式文件永远视为只读历史档案，绝不原地覆盖、重命名或删除，便于出问题随时回滚。
 * 2. 核心转换 `migrateV0RecordsToV1Events` 是纯函数，与文件 I/O 解耦，便于单测和内存态预览。
 * 3. 发布新 generation 文件使用操作系统级排他创建标志（`flag: 'wx'`），防止并发迁移或重复执行踩踏。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { isSurfaceEligible, type SessionEvent, type SessionEventType, type SessionMeta } from './session-engine.ts'

/**
 * 早期简化版 v0 日志行结构：
 * 兼容两种历史形态：
 * - 形态 A：精简对话行 `{ role, text, time? }`
 * - 形态 B：雏形事件行 `{ type, data, time? }`（缺少 `seq` 或 `surfaceOp`）
 */
export interface LegacyV0Record {
  readonly role?: 'system' | 'user' | 'assistant' | 'tool'
  readonly text?: string
  readonly time?: number
  readonly type?: string
  readonly data?: Record<string, unknown>
}

/** 磁盘迁移操作完成后的结构化审计报告 */
export interface MigrationReport {
  /** 只读源 v0 文件的绝对路径 */
  readonly sourcePath: string
  /** 新发布的 v1 文件的绝对路径 */
  readonly targetPath: string
  /** 迁移对应的会话 ID */
  readonly sessionId: string
  /** 源 Schema 版本号（固定为 0） */
  readonly sourceVersion: 0
  /** 目标 Schema 版本号（固定为 1） */
  readonly targetVersion: 1
  /** 生成的规范 v1 事件总数（含末尾 `session/end-seed` 界碑） */
  readonly migratedEventCount: number
  /** 降级转换或跳过无法识别行时记录的告警列表（绝不静默吞掉问题） */
  readonly warnings: string[]
}

/**
 * 纯函数：把一组旧版 v0 记录无损转换为规范的 v1 `SessionEvent[]`。
 *
 * 转换规则：
 * 1. 若记录包含 `{ role, text }`：
 *    - `user` -> 递增轮次号，成对生成 `turn/start` 与 `user/message`（附 `surfaceOp: append`）
 *    - `assistant` -> 兜底确保轮次号 >= 1，生成 `assistant/message` 与 `turn/end (completed)`
 *    - `system` -> 生成 `system/message`（附 `surfaceOp: append`）
 *    - `tool` -> 因缺少 `toolCallId` 无法严格配对，安全降级为 `user/message (source: 'context')` 并记入 `warnings`
 * 2. 若记录包含 `{ type, data }`：
 *    - 分配连续 `seq`，并按 `isSurfaceEligible(type)` 决定是否补齐 `surfaceOp: append`
 * 3. 其他无法识别的记录：跳过并记录告警到 `warnings`。
 * 4. 在所有转换结果末尾追加 `session/end-seed {}` 界碑，分隔旧版迁移历史与未来新事件。
 *
 * @param records 从 v0 文件解析出的原始记录数组
 * @returns 规范的 v1 事件列表及转换告警列表
 */
export function migrateV0RecordsToV1Events(
  records: readonly LegacyV0Record[],
): { events: SessionEvent[]; warnings: string[] } {
  const events: SessionEvent[] = []
  const warnings: string[] = []
  // 从 0 开始严格递增，确保满足 Session 构造函数的连续 seq 不变式
  let seq = 0
  let currentTurn = 0

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!
    // 校验原始时间戳是否有限数值；缺失或异常时回退为当前时间
    const time = typeof rec.time === 'number' && Number.isFinite(rec.time) ? rec.time : Date.now()

    // 情况 A：老格式只有精简的 { role, text }
    if (rec.role && typeof rec.text === 'string') {
      if (rec.role === 'user') {
        // 1. 每条老用户消息视为新开一轮，补齐 turn/start 边界事件
        currentTurn += 1
        events.push({
          seq: seq++,
          time,
          type: 'turn/start',
          data: { turn: currentTurn },
        })
        // 2. 封装为规范 user/message，并标记进入模型可见 Surface
        events.push({
          seq: seq++,
          time,
          type: 'user/message',
          data: {
            turn: currentTurn,
            step: 1,
            message: {
              role: 'user',
              id: `migrated_u_${seq}`,
              source: 'user',
              content: [{ type: 'text', text: rec.text }],
            },
          },
          surfaceOp: { op: 'append' },
        })
      } else if (rec.role === 'assistant') {
        // 若老记录以 assistant 开头（没有前驱 user），兜底归入第 1 轮
        if (currentTurn === 0) currentTurn = 1
        events.push({
          seq: seq++,
          time,
          type: 'assistant/message',
          data: {
            turn: currentTurn,
            step: 1,
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: rec.text }],
            },
          },
          surfaceOp: { op: 'append' },
        })
        // 助手回复完成后补齐 turn/end，保持轮次括号闭合
        events.push({
          seq: seq++,
          time,
          type: 'turn/end',
          data: { turn: currentTurn, reason: 'completed' },
        })
      } else if (rec.role === 'system') {
        // 系统消息归属到至少第 1 轮，同时进入 Surface
        events.push({
          seq: seq++,
          time,
          type: 'system/message',
          data: {
            turn: Math.max(1, currentTurn),
            step: 1,
            message: {
              role: 'system',
              content: [{ type: 'text', text: rec.text }],
            },
          },
          surfaceOp: { op: 'append' },
        })
      } else {
        // 旧版 role: "tool" 缺少 toolCallId，若硬塞进 tool/result 会导致 LLM API 校验失败；
        // 因此安全降级为 context 来源的文本消息，既保留历史信息又显式记账告警
        warnings.push(`第 ${i + 1} 行 role="${rec.role}" 缺少 toolCallId，已作为 context 文本安全降级保留`)
        events.push({
          seq: seq++,
          time,
          type: 'user/message',
          data: {
            turn: Math.max(1, currentTurn),
            step: 1,
            message: {
              role: 'user',
              id: `migrated_tool_${seq}`,
              source: 'context',
              content: [{ type: 'text', text: `[迁移工具输出] ${rec.text}` }],
            },
          },
          surfaceOp: { op: 'append' },
        })
      }
      continue
    }

    // 情况 B：老格式已有 type/data，但缺少 seq 或 surfaceOp
    if (rec.type && rec.data) {
      const evType = rec.type as SessionEventType
      const ev: SessionEvent = {
        seq: seq++,
        time,
        type: evType,
        data: rec.data as SessionEvent['data'],
        // 仅对允许进入 Surface 的消息事件自动补齐 op: 'append'，非消息事件保持缺省
        ...(isSurfaceEligible(evType) ? { surfaceOp: { op: 'append' as const } } : {}),
      }
      events.push(ev)
      continue
    }

    // 情况 C：既不是 { role, text } 也不是 { type, data }，记录行号告警并跳过
    warnings.push(`第 ${i + 1} 行无法识别为合法 v0 记录，已跳过`)
  }

  // 在迁移结果末尾写入生命周期界碑，清晰分隔旧版迁移历史与未来新写入
  events.push({
    seq: seq++,
    time: Date.now(),
    type: 'session/end-seed',
    data: {},
  })

  return { events, warnings }
}

/**
 * 读取磁盘上的 v0 文件（`<sessionId>.jsonl`），排他生成新版 `<sessionId>.v1.jsonl`（绝不修改源文件！）。
 *
 * @param sourceFilePath 源 v0 会话文件路径
 * @param sessionId 目标会话 ID（清洗非法字符后作为 `.v1.jsonl` 文件名前缀）
 * @param meta 可选的附加会话元数据，写入新文件 `_header`
 * @returns 迁移报告，包含新旧路径、迁移事件数与全部告警
 */
export function migrateV0FileToV1(
  sourceFilePath: string,
  sessionId: string,
  meta: SessionMeta = {},
): MigrationReport {
  // 1. 解析并校验源 v0 文件存在
  const sourcePath = path.resolve(sourceFilePath)
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`找不到源 v0 会话文件: ${sourcePath}`)
  }

  // 2. 按行读取（兼容 Windows \r\n 与 Unix \n），过滤空行
  const rawLines = fs
    .readFileSync(sourcePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)

  // 3. 完整解码所有旧记录；若任一行 JSON 损坏，立即带行号报错中止，不产出半成品 v1 文件
  const records: LegacyV0Record[] = rawLines.map((line, idx) => {
    try {
      return JSON.parse(line) as LegacyV0Record
    } catch (err) {
      throw new Error(`源 v0 文件第 ${idx + 1} 行 JSON 损坏: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

  // 4. 在内存中通过纯函数完成 v0 -> v1 转换
  const { events, warnings } = migrateV0RecordsToV1Events(records)

  // 5. 清洗会话 ID 并拼装同目录下的新 generation 文件路径（<safeId>.v1.jsonl）
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const targetPath = path.join(path.dirname(sourcePath), `${safeId}.v1.jsonl`)

  // 6. 构造包含版本标识与来源追溯字段的 `_header` 首行及完整 JSONL 载荷
  const headerLine = JSON.stringify({ _header: true, formatVersion: 1, id: sessionId, meta, migratedFrom: path.basename(sourcePath) })
  const payload = [headerLine, ...events.map((e) => JSON.stringify(e))].join('\n') + '\n'

  // 7. 使用操作系统级排他创建标志 flag: 'wx'：
  //    如果目标 v1 文件已存在，底层会原子地抛出 EEXIST，绝不静默覆盖既有发布！
  fs.writeFileSync(targetPath, payload, { encoding: 'utf8', flag: 'wx' })

  return {
    sourcePath,
    targetPath,
    sessionId,
    sourceVersion: 0,
    targetVersion: 1,
    migratedEventCount: events.length,
    warnings,
  }
}
