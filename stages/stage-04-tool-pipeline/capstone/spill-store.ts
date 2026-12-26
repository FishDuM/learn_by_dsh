/**
 * 阶段 4 大作业模块：Spill 大输出溢写存储与策略插件（ctx.spillStore）
 *
 * 对应 dsh 源码：packages/spill/spill/src/types.ts & docs/subsystems/spill.zh.md
 *
 * 为什么 2026 年的 Agent 不再“粗暴截断工具大输出”？
 * - 粗暴截断（slice(0, 2000)）：构建报错的真正原因往往在第 850 行，截断直接把答案扔掉了！
 * - Spill 溢写：把完整原文原样落盘到独立文件，返回紧凑的“头尾预览 + 不透明定位符 locator + 按行回读提示”，
 *   让模型按需调用 `read_spill(locator, startLine, maxLines)` 精准查阅任意片段——既省 Token 又零信息丢失！
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import { defineTool, type ToolExecutionEnvelope, type ToolExecutionOutcome, type ToolRegistry } from './tool-pipeline.ts'

/**
 * Spill 落盘后返回给上层与模型的引用凭证。
 *
 * 安全不变式：`locator` 是**不透明定位符（opaque locator）**，并非文件系统真实路径。
 * 模型只能凭该句柄向 `SpillStoreService` 查询索引表，无法借此拼接 `../` 读取宿主任意文件。
 */
export interface SpillRef {
  /** 不透明定位符 ID（由存储层生成并维护映射，不可当作路径直接信任） */
  readonly locator: string
  /** 完整内容的 UTF-8 字节数 */
  readonly bytes: number
  /** 完整内容按换行符拆分的物理总行数 */
  readonly totalLines: number
  /** 面向模型的取回提示文案，指导其使用 read_spill 分页读取 */
  readonly retrievalHint: string
}

/**
 * 写入一条 Spill 溢写记录时的输入参数。
 */
export interface SaveSpillInput {
  /** 产生大输出的工具名称（会经正则清洗后嵌入文件名） */
  readonly toolName: string
  /** 对应的工具调用 ID（用于区分同工具的多次溢写） */
  readonly callId: string
  /** 需要无损落盘的完整文本内容 */
  readonly content: string
}

/**
 * `read_spill` 分页回读后的结构化结果。
 */
export interface SpillReadResult {
  /** 命中的不透明定位符 */
  readonly locator: string
  /** 实际返回的起始行号（1-based，已钳制到合法范围） */
  readonly startLine: number
  /** 实际返回的结束行号（1-based，含） */
  readonly endLine: number
  /** 该溢写文件的总行数 */
  readonly totalLines: number
  /** 截取出的行切片文本 */
  readonly content: string
}

/**
 * 本地文件版 Spill 溢写存储服务（挂载为 `ctx.spillStore`）。
 *
 * 职责：
 * - 将超长工具输出原样落盘到独立 `baseDir` 目录；
 * - 维护内存索引 `records`（locator -> 元数据与真实路径），隔绝模型对真实路径的直接访问；
 * - 提供带范围钳制的按行分页读取能力。
 */
export class SpillStoreService {
  /** 溢写文件根目录（构造时已规整为绝对路径） */
  readonly baseDir: string
  /** 不透明定位符到磁盘文件元数据的受控映射表 */
  private readonly records = new Map<string, { filePath: string; bytes: number; totalLines: number; toolName: string }>()
  /** 进程内自增序号，确保同一会话多次溢写不会互相覆盖文件名 */
  private counter = 0

  /**
   * @param baseDir 用于存放溢写文本文件的目录路径
   */
  constructor(baseDir: string) {
    // 1. 解析为绝对路径并确保目录存在（recursive: true 保证幂等）
    this.baseDir = path.resolve(baseDir)
    fs.mkdirSync(this.baseDir, { recursive: true })
  }

  /**
   * 将完整文本内容持久化保存为一份 Spill 文件并返回不透明定位符。
   * @param input 工具名、调用 ID 与原始文本
   * @returns 包含不透明 `locator`、字节数、总行数与回读提示的 `SpillRef`
   */
  saveText(input: SaveSpillInput): SpillRef {
    // 1. 自增计数并清洗工具名与 callId，防止特殊字符或路径分隔符污染文件名
    this.counter += 1
    const safeTool = input.toolName.replace(/[^a-zA-Z0-9_-]/g, '_')
    const safeCall = input.callId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const locator = `spill_${this.counter}_${safeTool}_${safeCall}.txt`
    const filePath = path.join(this.baseDir, locator)
    // 2. 以 UTF-8 原样落盘完整文本，确保零信息丢失
    fs.writeFileSync(filePath, input.content, 'utf8')

    // 3. 统计真实 UTF-8 字节数与物理行数，并登记到受控映射表
    const bytes = Buffer.byteLength(input.content, 'utf8')
    const totalLines = input.content.split('\n').length
    this.records.set(locator, { filePath, bytes, totalLines, toolName: input.toolName })

    // 4. 返回不透明 locator 与面向模型的分页调用提示，不暴露宿主磁盘绝对路径
    return {
      locator,
      bytes,
      totalLines,
      retrievalHint: `完整输出已保存至 ${locator}（共 ${totalLines} 行 / ${bytes} 字节）。如需查看具体片段，请调用 read_spill({ locator: "${locator}", startLine: 1, maxLines: 50 })。`,
    }
  }

  /**
   * 按不透明定位符分页读取溢写文件内容。
   * @param locator 由 `saveText` 返回的定位符 ID（未知或非法 ID 会直接抛错）
   * @param startLine 起始行号（1-based，默认第 1 行）
   * @param maxLines 单次最多返回行数（默认 50，硬上限 200 防止一次回读再次撑爆上下文）
   * @returns 分页切片及实际起止行号信息
   */
  readLines(locator: string, startLine = 1, maxLines = 50): SpillReadResult {
    // 1. 仅允许查表命中已登记的 locator，彻底阻断路径穿越攻击
    const rec = this.records.get(locator)
    if (!rec || !fs.existsSync(rec.filePath)) {
      throw new Error(`找不到 spill 定位符: "${locator}"`)
    }
    // 2. 读入全文并按行切分，随后对 startLine 与 maxLines 执行安全边界钳制
    const allLines = fs.readFileSync(rec.filePath, 'utf8').split('\n')
    const start = Math.max(1, Math.min(allLines.length, Math.floor(startLine)))
    const limit = Math.max(1, Math.min(200, Math.floor(maxLines)))
    // 3. 将 1-based 行号转换为 0-based 数组下标切片
    const slice = allLines.slice(start - 1, start - 1 + limit)
    return {
      locator,
      startLine: start,
      endLine: start + slice.length - 1,
      totalLines: allLines.length,
      content: slice.join('\n'),
    }
  }

  /**
   * 列出当前存储中已登记的全部溢写记录摘要（供 CLI 排查与测试断言使用）。
   * @returns 不含宿主真实绝对路径的摘要列表
   */
  list(): Array<{ locator: string; toolName: string; bytes: number; totalLines: number }> {
    return [...this.records.entries()].map(([locator, meta]) => ({
      locator,
      toolName: meta.toolName,
      bytes: meta.bytes,
      totalLines: meta.totalLines,
    }))
  }
}

/**
 * 自动溢写策略插件的配置选项。
 */
export interface SpillPolicyOptions {
  /** Spill 文件落盘目录 */
  readonly spillDir: string
  /** 超过多少字符触发自动溢写（默认 800） */
  readonly maxInlineChars?: number
  /** 预览保留头部与尾部字符数（默认 160） */
  readonly previewChars?: number
}

/**
 * 创建 Spill 自动溢写策略插件。
 *
 * 组合动作：
 * 1. 创建并暴露 `ctx.spillStore` 服务；
 * 2. 自动向 `ctx.tools` 注册只读且并发安全的 `read_spill` 分页回读工具；
 * 3. 在 `tools/post-execute` waterfall 上拦截超长文本输出并改写为紧凑预览 + `retrievalHint`。
 *
 * @param options 溢写目录与阈值配置
 * @returns 插件定义
 */
export function createSpillPolicyPlugin(options: SpillPolicyOptions): PluginDefinition {
  const maxInlineChars = options.maxInlineChars ?? 800
  const previewChars = options.previewChars ?? 160

  return {
    name: 'spill-policy',
    inject: ['tools'],
    provides: ['spillStore'],
    apply(ctx: MiniContext) {
      // 1. 初始化并向当前作用域提供 spillStore 服务
      const store = new SpillStoreService(options.spillDir)
      ctx.provide('spillStore', store)

      // 2. 注册配套回读工具 read_spill（纯只读查询，标记 isConcurrencySafe: true）
      const tools = ctx.getService<ToolRegistry>('tools')
      tools.register(
        defineTool<{ locator: string; startLine?: number; maxLines?: number }>({
          name: 'read_spill',
          description: '按行分页回读被 Spill 自动溢写落盘的完整工具输出',
          parameters: {
            locator: { type: 'string', description: 'Spill 返回的定位符 ID', required: true },
            startLine: { type: 'integer', description: '起始行号（从 1 开始）' },
            maxLines: { type: 'integer', description: '读取行数（默认 50，最多 200）' },
          },
          isConcurrencySafe: true,
          async execute(args) {
            return store.readLines(args.locator, args.startLine ?? 1, args.maxLines ?? 50)
          },
        }),
      )

      // 3. 在 tools/post-execute 上挂载后置改写钩子（先调 next() 等下游生成结果，再检查是否超长）
      ctx.on(
        'tools/post-execute',
        (
          env: ToolExecutionEnvelope,
          out: ToolExecutionOutcome,
          next: () => Promise<ToolExecutionOutcome> | ToolExecutionOutcome,
        ) => {
          const maybe = next()

          /**
           * 对单条工具输出执行按需溢写改写。
           * 不变式：必须跳过 read_spill 本身，避免“回读大片段 -> 又被溢写 -> 再回读”的无限递归。
           */
          const applySpill = (res: ToolExecutionOutcome): ToolExecutionOutcome => {
            // 3.1 递归防护：read_spill 本身不再触发递归溢写
            if (env.name === 'read_spill') return res
            // 3.2 仅对首块为 text 且长度超过内联上限的结果触发溢写
            const first = res.content[0]
            if (!first || first.type !== 'text' || first.text.length <= maxInlineChars) {
              return res
            }
            // 3.3 无损保存完整原文并拿到不透明定位符与回读提示
            const ref = store.saveText({
              toolName: env.name,
              callId: env.callId,
              content: first.text,
            })
            // 3.4 截取头尾预览，保留最常见的开头上下文与结尾报错信息
            const head = first.text.slice(0, previewChars)
            const tail = first.text.slice(-previewChars)
            const summary = [
              `[Spill 自动溢写] 原始输出共 ${first.text.length} 字符（已超过内联上限 ${maxInlineChars}）。`,
              ref.retrievalHint,
              `--- 头部预览 ---\n${head}`,
              `--- 尾部预览 ---\n${tail}`,
            ].join('\n\n')

            // 3.5 返回浅拷贝的新 outcome，避免原地修改下游共享对象
            return {
              ...res,
              content: [{ type: 'text', text: summary }],
            }
          }

          // 3.6 兼容下游 next() 返回 Promise 或同步值的两种情形
          if (maybe && typeof (maybe as Promise<ToolExecutionOutcome>).then === 'function') {
            return (maybe as Promise<ToolExecutionOutcome>).then(applySpill)
          }
          return applySpill(maybe as ToolExecutionOutcome)
        },
      )
    },
  }
}
