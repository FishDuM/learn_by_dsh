/**
 * 阶段 0 大作业：会话 JSON 存取 与 Markdown 成本审阅报告导出
 *
 * 职责分离：本模块只负责序列化与本地文件系统读写，不依赖任何 LLM 客户端或终端 I/O。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { SessionSnapshot } from './types.ts'

/**
 * 将会话快照序列化为带 2 空格缩进的可读 JSON 文件。
 * 会自动解析为绝对路径并递归创建缺失的父目录（如 `.mini-dsh-data/`）。
 *
 * @param filePath 目标文件路径（支持相对路径）
 * @param snapshot 待保存的会话快照
 */
export function saveSessionJson(filePath: string, snapshot: SessionSnapshot): void {
  // 1. 归一化为绝对路径，避免不同工作目录下写入位置不可预期
  const resolved = path.resolve(filePath)
  // 2. 递归创建父目录（equivalent to mkdir -p），防止首次保存时报 ENOENT
  fs.mkdirSync(path.dirname(resolved), { recursive: true })
  // 3. 以 UTF-8 编码落盘，保留中文可读性方便直接用编辑器审阅 diff
  fs.writeFileSync(resolved, JSON.stringify(snapshot, null, 2), 'utf8')
}

/**
 * 从磁盘读取并校验会话快照 JSON 文件。
 *
 * @param filePath 快照文件路径
 * @returns 通过基础结构校验的 `SessionSnapshot`
 * @throws 当版本号不为 1 或 `messages` 不是数组时抛出明确错误
 */
export function loadSessionJson(filePath: string): SessionSnapshot {
  const resolved = path.resolve(filePath)
  const raw = fs.readFileSync(resolved, 'utf8')
  const parsed = JSON.parse(raw) as SessionSnapshot
  // 运行时校验格式不变式：TypeScript 类型断言不会在运行时保护损坏或旧版本的 JSON 文件
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.messages)) {
    throw new Error(`无效的会话快照文件: ${resolved}`)
  }
  return parsed
}

/**
 * 导出带思考过程折叠块与 KV-Cache 成本分析表的完整 Markdown 报告。
 * 使用原生 HTML `<details>`/`<summary>` 标签包裹推理过程，在 GitHub 与 VitePress 中均可交互展开。
 *
 * @param snapshot 待导出的会话快照
 * @returns 完整的 Markdown 文本内容
 */
export function exportSessionMarkdown(snapshot: SessionSnapshot): string {
  const lines: string[] = []
  // 1. 汇总整场会话的输入、输出、缓存命中与费用总额，便于在报告顶部一眼看清 ROI
  const totalInput = snapshot.metrics.reduce((acc, m) => acc + m.inputTokens, 0)
  const totalOutput = snapshot.metrics.reduce((acc, m) => acc + m.outputTokens, 0)
  const totalCached = snapshot.metrics.reduce((acc, m) => acc + m.cachedTokens, 0)
  const totalCost = snapshot.metrics.reduce((acc, m) => acc + m.costUsd, 0)
  const totalSaved = snapshot.metrics.reduce((acc, m) => acc + m.savedUsd, 0)
  // 防除零：空会话或 0 输入时展示为 0.0% 而非 NaN%
  const overallHit = totalInput > 0 ? ((totalCached / totalInput) * 100).toFixed(1) : '0.0'

  // 2. 写入报告标题与元数据摘要清单
  lines.push(`# dsh-chat-cli 会话审阅报告`)
  lines.push('')
  lines.push(`- **会话 ID**：\`${snapshot.id}\``)
  lines.push(`- **提供方 / 模型**：\`${snapshot.provider} / ${snapshot.model}\``)
  lines.push(`- **创建时间**：${snapshot.createdAt}`)
  lines.push(`- **更新时间**：${snapshot.updatedAt}`)
  lines.push(`- **累计输入 / 输出 Token**：${totalInput} / ${totalOutput}`)
  lines.push(`- **累计 KV Cache 命中率**：**${overallHit}%**（命中 ${totalCached} tokens）`)
  lines.push(`- **估算总费用**：\$${totalCost.toFixed(6)}（缓存节省 \$${totalSaved.toFixed(6)}）`)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 对话正文')
  lines.push('')

  // 3. 按消息角色渲染对话正文；注意 `system` 用引用块区分，`assistant.reasoning` 放入折叠块
  for (const msg of snapshot.messages) {
    if (msg.role === 'system') {
      lines.push(`### System Prompt`)
      lines.push('')
      // 将多行 System Prompt 每一行前都补上 `> `，保证完整留在 Markdown 引用块内
      lines.push('> ' + (msg.content ?? '').replace(/\n/g, '\n> '))
      lines.push('')
    } else if (msg.role === 'user') {
      lines.push(`### 👤 用户`)
      lines.push('')
      lines.push(msg.content ?? '')
      lines.push('')
    } else if (msg.role === 'assistant') {
      lines.push(`### 🤖 助手`)
      lines.push('')
      // 仅当存在非空思考过程时输出折叠块，避免为非推理模型生成空的 `<details>`
      if (msg.reasoning && msg.reasoning.trim().length > 0) {
        lines.push('<details>')
        lines.push('<summary>💭 展开查看推理思考过程 (Reasoning)</summary>')
        lines.push('')
        lines.push(msg.reasoning.trim())
        lines.push('')
        lines.push('</details>')
        lines.push('')
      }
      lines.push(msg.content ?? '')
      lines.push('')
    }
  }

  // 4. 若已有指标记录，追加逐轮延迟、命中率与费用明细表（备注按“中断 > 击穿 > 冷启动 > 正常”优先级标注）
  if (snapshot.metrics.length > 0) {
    lines.push('---')
    lines.push('')
    lines.push('## 每轮 Token、延迟与 KV-Cache 成本统计')
    lines.push('')
    lines.push('| 轮次 | 模型 | TTFT | 总耗时 | 输入 Token | 缓存命中 | 命中率 | 输出 Token | 估算费用 | 备注 |')
    lines.push('| :---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |')
    for (const m of snapshot.metrics) {
      const note = m.aborted
        ? '已中断'
        : m.systemPromptChanged
          ? '⚠️ System 变更击穿'
          : m.turnIndex === 1
            ? '冷启动'
            : '正常'
      lines.push(
        `| ${m.turnIndex} | \`${m.model}\` | ${m.ttftMs}ms | ${m.totalMs}ms | ${m.inputTokens} | ${m.cachedTokens} | ${(m.cacheHitRate * 100).toFixed(1)}% | ${m.outputTokens} | \$${m.costUsd.toFixed(6)} | ${note} |`,
      )
    }
    lines.push('')
  }

  return lines.join('\n')
}
