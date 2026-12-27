/**
 * 阶段 9 核心模块 1：声明式 YAML 配置加载器、Profile/Bundle/Patch 分层合成与 HMR 协调器
 *
 * 对应 dsh 源码思想：
 * - packages/boot/src/config-loader.ts（配置分层与 `--dump-config` 诊断）
 * - packages/boot/src/profile.ts（dsh.profile / dsh.bundle / cordis.yml / cordis.patch.yml）
 * - packages/boot/src/hmr.ts（基于文件指纹与模块归属的热更新协调器）
 *
 * 核心教学目标：
 * 1. 零依赖实现一个够用、严谨、带行号报错的教学级 YAML 解析器 `parseYaml`：
 *    支持嵌套对象、数组、引号字符串、布尔/数字/null、注释、字面量多行块 `|`。
 * 2. 演示声明式分层合成顺序：
 *    bundle 默认配置 -> profile 基础配置 -> cordis.yml -> cordis.patch.yml 覆盖层，
 *    并提供 `dumpComposedConfig()` 供 `--dump-config` 命令行一键排障。
 * 3. 提供 `unwrapPluginExports(mod)` 兼容 default export、命名 `apply` 与 class Service 插件。
 * 4. 提供 `createShadowVsExplicitDemo()` 对比 `ctx.get(key)` 显式读取与可追踪影子 Proxy 的差异。
 * 5. 提供 `ProfileReconciler` 追踪真实文件变化，输出 `{ warnings, pending, restartReason }`，
 *    精准区分 `host-module` / `unmanaged-plugin` / `module-comparison` 与 `package-moved`。
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'

// ===================== 1. YAML 解析器类型与错误定义 =====================

/** YAML 解析后可能产生的标量类型 */
export type YamlScalar = string | number | boolean | null

/** YAML 解析结果递归值类型 */
export type YamlValue = YamlScalar | YamlObject | YamlArray

/** YAML 映射对象 */
export interface YamlObject {
  [key: string]: YamlValue
}

/** YAML 序列数组 */
export type YamlArray = YamlValue[]

/**
 * 带精确行号与原始文本摘录的 YAML 语法错误。
 * 相比笼统的 "Invalid YAML"，教学场景中精确到行号可以显著降低排障成本。
 */
export class YamlParseError extends Error {
  /** 出错的 1-based 行号 */
  readonly line: number
  /** 出错行的原始文本 */
  readonly source: string

  constructor(message: string, line: number, source: string) {
    super(`YAML 解析错误 (第 ${line} 行): ${message} | 原文: ${source.trim()}`)
    this.name = 'YamlParseError'
    this.line = line
    this.source = source
  }
}

interface RawLine {
  lineNumber: number
  indent: number
  raw: string
  trimmed: string
}

/**
 * 去除行尾 `#` 注释，但保留引号字符串内部与无前导空白的 `#`（例如 URL 片段）。
 */
function stripInlineComment(line: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (inDouble && ch === '\\') {
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      continue
    }
    if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t') {
        return line.slice(0, i).trimEnd()
      }
    }
  }
  return line.trimEnd()
}

/**
 * 解析单个 YAML 标量值：
 * - 单/双引号字符串
 * - 布尔值 `true` / `false`
 * - 空值 `null` / `~` / 空字符串
 * - 整数与浮点数
 * - 行内空数组 `[]` 与空对象 `{}`
 */
function parseScalar(raw: string, lineNumber: number, fullLine: string): YamlValue {
  const s = raw.trim()
  if (s === '' || s === 'null' || s === '~') return null
  if (s === 'true') return true
  if (s === 'false') return false
  if (s === '[]') return []
  if (s === '{}') return {}

  // 双引号字符串：支持常见转义字符
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) {
      throw new YamlParseError('双引号字符串未闭合', lineNumber, fullLine)
    }
    try {
      return JSON.parse(s) as string
    } catch {
      throw new YamlParseError('双引号字符串包含非法转义', lineNumber, fullLine)
    }
  }

  // 单引号字符串：YAML 中用两个连续单引号 `''` 表示字面单引号
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) {
      throw new YamlParseError('单引号字符串未闭合', lineNumber, fullLine)
    }
    return s.slice(1, -1).replaceAll("''", "'")
  }

  // 行内 JSON 风格简单数组，如 `[a, b, 3]`
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    return splitFlowItems(inner).map((item) => parseScalar(item, lineNumber, fullLine))
  }

  // 数字（十进制整数或小数）
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) {
    const num = Number(s)
    if (Number.isFinite(num)) return num
  }

  return s
}

/** 按顶层逗号切分行内数组，忽略引号内的逗号 */
function splitFlowItems(inner: string): string[] {
  const parts: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    if (ch === ',' && !inSingle && !inDouble) {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim().length > 0) parts.push(current.trim())
  return parts
}

/** 在顶层找到 `key: value` 的冒号位置（跳过引号内部） */
function findKeyColonIndex(text: string): number {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    if (ch === ':' && !inSingle && !inDouble) {
      const next = text[i + 1]
      if (next === undefined || next === ' ' || next === '\t') {
        return i
      }
    }
  }
  return -1
}

/** 解析键名（支持带引号的键名，如 `"@dsh/core": true`） */
function parseKey(rawKey: string, lineNumber: number, fullLine: string): string {
  const k = rawKey.trim()
  if (!k) throw new YamlParseError('映射键名不能为空', lineNumber, fullLine)
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    return String(parseScalar(k, lineNumber, fullLine))
  }
  return k
}

/**
 * 零依赖教学级 YAML 解析器。
 *
 * 支持特性：
 * - 嵌套映射对象（2 空格或任意一致缩进，禁止 Tab 缩进）
 * - 序列数组（`- item`、`- key: value` 及嵌套对象）
 * - 单/双引号字符串、布尔值、数字、null/`~`
 * - 整行与行尾 `#` 注释
 * - 字面量多行字符串块 `|`
 * - 行号精确的 `YamlParseError`
 */
export function parseYaml(input: string): YamlValue {
  const allLines = input.replace(/\r\n/g, '\n').split('\n')
  const nonEmpty: RawLine[] = []

  for (let i = 0; i < allLines.length; i += 1) {
    const raw = allLines[i]!
    const lineNumber = i + 1
    // 检查 Tab 缩进：YAML 规范禁止使用制表符做结构缩进
    const leadingMatch = /^[ \t]*/.exec(raw)
    const leading = leadingMatch ? leadingMatch[0] : ''
    if (leading.includes('\t')) {
      throw new YamlParseError('禁止使用 Tab 缩进，请改用空格', lineNumber, raw)
    }
    const stripped = stripInlineComment(raw)
    const trimmed = stripped.trim()
    if (!trimmed) continue
    nonEmpty.push({
      lineNumber,
      indent: leading.length,
      raw,
      trimmed,
    })
  }

  if (nonEmpty.length === 0) return {}

  // 读取字面量多行块 `|`：依据原始行数组保留相对缩进与空行
  const readLiteralBlock = (
    parentLineNumber: number,
    parentIndent: number,
    nextNonEmptyIndex: number,
  ): { text: string; nextIndex: number } => {
    const startRawIndex = parentLineNumber // 0-based 下一行
    let blockIndent: number | null = null
    const collected: string[] = []
    let lastRawIndex = startRawIndex - 1

    for (let i = startRawIndex; i < allLines.length; i += 1) {
      const line = allLines[i]!
      if (line.trim() === '') {
        collected.push('')
        lastRawIndex = i
        continue
      }
      const indent = line.length - line.trimStart().length
      if (blockIndent === null) {
        if (indent <= parentIndent) break
        blockIndent = indent
      }
      if (indent < blockIndent) break
      collected.push(line.slice(blockIndent))
      lastRawIndex = i
    }

    // 去掉块末尾多余空行，保留标准尾部换行语义
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop()
    }

    let nextIdx = nextNonEmptyIndex
    while (nextIdx < nonEmpty.length && nonEmpty[nextIdx]!.lineNumber <= lastRawIndex + 1) {
      nextIdx += 1
    }
    return {
      text: collected.length > 0 ? collected.join('\n') + '\n' : '',
      nextIndex: nextIdx,
    }
  }

  const parseNode = (index: number, minIndent: number): { value: YamlValue; nextIndex: number } => {
    const first = nonEmpty[index]
    if (!first) return { value: null, nextIndex: index }
    if (first.indent < minIndent) {
      throw new YamlParseError('缩进不足', first.lineNumber, first.raw)
    }
    if (first.trimmed === '-' || first.trimmed.startsWith('- ')) {
      return parseArray(index, first.indent)
    }
    if (findKeyColonIndex(first.trimmed) !== -1) {
      return parseObject(index, first.indent)
    }
    return {
      value: parseScalar(first.trimmed, first.lineNumber, first.raw),
      nextIndex: index + 1,
    }
  }

  const parseArray = (startIndex: number, baseIndent: number): { value: YamlArray; nextIndex: number } => {
    const arr: YamlArray = []
    let idx = startIndex

    while (idx < nonEmpty.length) {
      const line = nonEmpty[idx]!
      if (line.indent < baseIndent) break
      if (line.indent > baseIndent) {
        throw new YamlParseError(`数组缩进异常，预期 ${baseIndent} 空格，实际 ${line.indent}`, line.lineNumber, line.raw)
      }
      if (line.trimmed !== '-' && !line.trimmed.startsWith('- ')) break

      const afterDash = line.trimmed === '-' ? '' : line.trimmed.slice(2).trim()
      const itemContentIndent = line.indent + 2

      if (afterDash === '') {
        const next = nonEmpty[idx + 1]
        if (!next || next.indent <= baseIndent) {
          arr.push(null)
          idx += 1
        } else {
          const nested = parseNode(idx + 1, baseIndent + 1)
          arr.push(nested.value)
          idx = nested.nextIndex
        }
        continue
      }

      if (afterDash === '|') {
        const block = readLiteralBlock(line.lineNumber, line.indent, idx + 1)
        arr.push(block.text)
        idx = block.nextIndex
        continue
      }

      const colonIdx = findKeyColonIndex(afterDash)
      if (colonIdx !== -1) {
        // 列表项本身是一个内联开头的对象，例如 `- name: logger`
        const obj: YamlObject = {}
        const key = parseKey(afterDash.slice(0, colonIdx), line.lineNumber, line.raw)
        const valText = afterDash.slice(colonIdx + 1).trim()
        if (valText === '|') {
          const block = readLiteralBlock(line.lineNumber, line.indent, idx + 1)
          obj[key] = block.text
          idx = block.nextIndex
        } else if (valText === '') {
          const next = nonEmpty[idx + 1]
          if (next && next.indent >= itemContentIndent) {
            const nested = parseNode(idx + 1, itemContentIndent)
            obj[key] = nested.value
            idx = nested.nextIndex
          } else {
            obj[key] = null
            idx += 1
          }
        } else {
          obj[key] = parseScalar(valText, line.lineNumber, line.raw)
          idx += 1
        }

        // 若后续行缩进对齐到该列表项对象的键名位置，继续并入同一个对象
        const nextAfterFirstKey = nonEmpty[idx]
        if (nextAfterFirstKey && nextAfterFirstKey.indent >= itemContentIndent) {
          const rest = parseObject(idx, nextAfterFirstKey.indent)
          Object.assign(obj, rest.value)
          idx = rest.nextIndex
        }
        arr.push(obj)
        continue
      }

      arr.push(parseScalar(afterDash, line.lineNumber, line.raw))
      idx += 1
    }

    return { value: arr, nextIndex: idx }
  }

  const parseObject = (startIndex: number, baseIndent: number): { value: YamlObject; nextIndex: number } => {
    const obj: YamlObject = {}
    let idx = startIndex

    while (idx < nonEmpty.length) {
      const line = nonEmpty[idx]!
      if (line.indent < baseIndent) break
      if (line.indent > baseIndent) {
        throw new YamlParseError(`对象缩进异常，预期 ${baseIndent} 空格，实际 ${line.indent}`, line.lineNumber, line.raw)
      }
      if (line.trimmed === '-' || line.trimmed.startsWith('- ')) break

      const colonIdx = findKeyColonIndex(line.trimmed)
      if (colonIdx === -1) {
        throw new YamlParseError('期望 `key: value` 键值对', line.lineNumber, line.raw)
      }

      const key = parseKey(line.trimmed.slice(0, colonIdx), line.lineNumber, line.raw)
      const valText = line.trimmed.slice(colonIdx + 1).trim()

      if (valText === '|') {
        const block = readLiteralBlock(line.lineNumber, line.indent, idx + 1)
        obj[key] = block.text
        idx = block.nextIndex
        continue
      }

      if (valText === '') {
        const next = nonEmpty[idx + 1]
        if (!next || next.indent < baseIndent) {
          obj[key] = null
          idx += 1
        } else if (next.indent === baseIndent && (next.trimmed === '-' || next.trimmed.startsWith('- '))) {
          // 兼容 YAML 中常见的同缩进列表写法：
          // items:
          // - a
          const nestedArr = parseArray(idx + 1, baseIndent)
          obj[key] = nestedArr.value
          idx = nestedArr.nextIndex
        } else if (next.indent > baseIndent) {
          const nested = parseNode(idx + 1, baseIndent + 1)
          obj[key] = nested.value
          idx = nested.nextIndex
        } else {
          obj[key] = null
          idx += 1
        }
        continue
      }

      obj[key] = parseScalar(valText, line.lineNumber, line.raw)
      idx += 1
    }

    return { value: obj, nextIndex: idx }
  }

  const root = parseNode(0, 0)
  if (root.nextIndex < nonEmpty.length) {
    const extra = nonEmpty[root.nextIndex]!
    throw new YamlParseError('存在无法归属的额外内容', extra.lineNumber, extra.raw)
  }
  return root.value
}

// ===================== 2. Profile / Bundle / Patch 分层合成 =====================

/** 单个插件声明条目（可从 YAML 或 bundle/profile 清单加载） */
export interface PluginEntryConfig {
  /** 插件名或包名 */
  name: string
  /** 是否启用，默认 true */
  enabled?: boolean
  /** 透传给插件的配置对象 */
  config?: YamlObject
  /** 模块路径（可选，供 HMR 协调器追踪文件变更） */
  moduleUrl?: string
}

/** `dsh.bundle` 能力包声明 */
export interface DshBundleConfig {
  name: string
  version?: string
  defaults?: YamlObject
  plugins?: PluginEntryConfig[]
}

/** `dsh.profile` 运行画像声明 */
export interface DshProfileConfig {
  name: string
  version?: string
  bundles?: string[]
  env?: Record<string, string>
  plugins?: PluginEntryConfig[]
  settings?: YamlObject
}

/** 单层配置来源记录，用于 `--dump-config` 溯源 */
export interface ConfigLayerTrace {
  layer: 'bundle' | 'profile' | 'cordis.yml' | 'cordis.patch.yml'
  source: string
  keys: string[]
}

/** 分层合成后的最终配置对象 */
export interface ComposedProfileConfig {
  profile: string
  version: string
  bundles: string[]
  env: Record<string, string>
  settings: YamlObject
  plugins: PluginEntryConfig[]
  traces: ConfigLayerTrace[]
}

/** 合成输入参数 */
export interface ComposeProfileInput {
  profile: DshProfileConfig
  bundles?: DshBundleConfig[]
  /** `cordis.yml` 的原始 YAML 文本或已解析对象 */
  cordisYaml?: string | YamlObject
  /** `cordis.patch.yml` 的原始 YAML 文本或已解析对象 */
  patchYaml?: string | YamlObject
}

function isPlainObject(v: unknown): v is YamlObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 递归深合并对象；数组默认整体替换，对象逐键合并，`null` 覆盖为 `null` */
function deepMergeObject(target: YamlObject, patch: YamlObject): YamlObject {
  const out: YamlObject = { ...target }
  for (const [key, value] of Object.entries(patch)) {
    const prev = out[key]
    if (isPlainObject(prev) && isPlainObject(value)) {
      out[key] = deepMergeObject(prev, value)
    } else if (Array.isArray(value)) {
      out[key] = [...value]
    } else if (isPlainObject(value)) {
      out[key] = deepMergeObject({}, value)
    } else {
      out[key] = value
    }
  }
  return out
}

/** 按插件名合并列表：同名覆盖并保留配置深合并，新插件追加到末尾 */
function mergePluginLists(base: PluginEntryConfig[], incoming: PluginEntryConfig[]): PluginEntryConfig[] {
  const map = new Map<string, PluginEntryConfig>()
  const order: string[] = []
  for (const item of base) {
    map.set(item.name, {
      ...item,
      config: item.config ? deepMergeObject({}, item.config) : undefined,
    })
    order.push(item.name)
  }
  for (const item of incoming) {
    const prev = map.get(item.name)
    if (!prev) {
      map.set(item.name, {
        ...item,
        config: item.config ? deepMergeObject({}, item.config) : undefined,
      })
      order.push(item.name)
    } else {
      map.set(item.name, {
        name: item.name,
        enabled: item.enabled ?? prev.enabled,
        moduleUrl: item.moduleUrl ?? prev.moduleUrl,
        config: deepMergeObject(prev.config ?? {}, item.config ?? {}),
      })
    }
  }
  return order.map((k) => map.get(k)!)
}

function asPluginEntries(raw: YamlValue | undefined): PluginEntryConfig[] {
  if (!Array.isArray(raw)) return []
  const result: PluginEntryConfig[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      result.push({ name: item, enabled: true })
      continue
    }
    if (isPlainObject(item) && typeof item['name'] === 'string') {
      result.push({
        name: item['name'],
        enabled: typeof item['enabled'] === 'boolean' ? item['enabled'] : true,
        moduleUrl: typeof item['moduleUrl'] === 'string' ? item['moduleUrl'] : undefined,
        config: isPlainObject(item['config']) ? item['config'] : undefined,
      })
    }
  }
  return result
}

function parseLayerObject(raw: string | YamlObject | undefined, layerName: string): YamlObject {
  if (raw === undefined) return {}
  if (typeof raw !== 'string') return raw
  const parsed = parseYaml(raw)
  if (!isPlainObject(parsed)) {
    throw new Error(`${layerName} 顶层必须是 YAML 映射对象`)
  }
  return parsed
}

/**
 * 组合 `dsh.bundle` + `dsh.profile` + `cordis.yml` + `cordis.patch.yml`。
 *
 * 合并优先级从低到高：
 * 1. `dsh.bundle` 默认值（按 `profile.bundles` 声明顺序依次叠加）
 * 2. `dsh.profile` 画像配置
 * 3. `cordis.yml` 主配置
 * 4. `cordis.patch.yml` 本地覆写补丁（用于热调试与环境特化）
 */
export function composeProfileConfig(input: ComposeProfileInput): ComposedProfileConfig {
  const traces: ConfigLayerTrace[] = []
  const bundleOrder = [...(input.profile.bundles ?? [])]
  const bundleMap = new Map<string, DshBundleConfig>()
  for (const bundle of input.bundles ?? []) {
    bundleMap.set(bundle.name, bundle)
  }

  let settings: YamlObject = {}
  let plugins: PluginEntryConfig[] = []
  const env: Record<string, string> = {}

  // 第 1 层：bundles
  for (const bundleName of bundleOrder) {
    const bundle = bundleMap.get(bundleName)
    if (!bundle) continue
    if (bundle.defaults) {
      settings = deepMergeObject(settings, bundle.defaults)
    }
    if (bundle.plugins) {
      plugins = mergePluginLists(plugins, bundle.plugins)
    }
    traces.push({
      layer: 'bundle',
      source: bundle.name,
      keys: Object.keys(bundle.defaults ?? {}),
    })
  }

  // 第 2 层：profile
  if (input.profile.settings) {
    settings = deepMergeObject(settings, input.profile.settings)
  }
  if (input.profile.plugins) {
    plugins = mergePluginLists(plugins, input.profile.plugins)
  }
  if (input.profile.env) {
    Object.assign(env, input.profile.env)
  }
  traces.push({
    layer: 'profile',
    source: input.profile.name,
    keys: Object.keys(input.profile.settings ?? {}),
  })

  // 第 3 层：cordis.yml
  const cordisObj = parseLayerObject(input.cordisYaml, 'cordis.yml')
  if (Object.keys(cordisObj).length > 0) {
    if (isPlainObject(cordisObj['settings'])) {
      settings = deepMergeObject(settings, cordisObj['settings'])
    }
    if (isPlainObject(cordisObj['env'])) {
      for (const [k, v] of Object.entries(cordisObj['env'])) {
        if (v !== null) env[k] = String(v)
      }
    }
    const cordisPlugins = asPluginEntries(cordisObj['plugins'])
    if (cordisPlugins.length > 0) {
      plugins = mergePluginLists(plugins, cordisPlugins)
    }
    traces.push({
      layer: 'cordis.yml',
      source: 'cordis.yml',
      keys: Object.keys(cordisObj),
    })
  }

  // 第 4 层：cordis.patch.yml
  const patchObj = parseLayerObject(input.patchYaml, 'cordis.patch.yml')
  if (Object.keys(patchObj).length > 0) {
    if (isPlainObject(patchObj['settings'])) {
      settings = deepMergeObject(settings, patchObj['settings'])
    }
    if (isPlainObject(patchObj['env'])) {
      for (const [k, v] of Object.entries(patchObj['env'])) {
        if (v !== null) env[k] = String(v)
      }
    }
    const patchPlugins = asPluginEntries(patchObj['plugins'])
    if (patchPlugins.length > 0) {
      plugins = mergePluginLists(plugins, patchPlugins)
    }
    traces.push({
      layer: 'cordis.patch.yml',
      source: 'cordis.patch.yml',
      keys: Object.keys(patchObj),
    })
  }

  return {
    profile: input.profile.name,
    version: input.profile.version ?? '0.1.0',
    bundles: bundleOrder,
    env,
    settings,
    plugins,
    traces,
  }
}

/** 序列化合成后的最终配置，供 `--dump-config` 直接输出检查 */
export function dumpComposedConfig(composed: ComposedProfileConfig): string {
  return JSON.stringify(composed, null, 2)
}

// ===================== 3. 插件导出解包器 =====================

/** Class Service 插件构造函数约定（可选静态 inject 与原型 start/stop） */
export interface ServicePluginConstructor {
  new (ctx: MiniContext, config?: YamlObject): {
    start?: () => void
    stop?: () => void
  }
  name: string
  serviceKey?: string
  inject?: readonly string[]
}

/** 支持的插件模块导出形态 */
export type PluginModuleLike =
  | PluginDefinition
  | { default?: unknown; apply?: unknown; name?: string; inject?: readonly string[] }
  | ((ctx: MiniContext, config?: YamlObject) => void | Disposer)
  | ServicePluginConstructor

function isClassConstructor(fn: unknown): fn is ServicePluginConstructor {
  if (typeof fn !== 'function') return false
  const src = Function.prototype.toString.call(fn)
  return /^class\s/.test(src)
}

/**
 * 统一解包不同风格的 ESM 插件导出：
 * 1. `export default { name, inject, apply }` 对象插件
 * 2. `export function apply(ctx)` + 可选 `export const name/inject` 命名导出
 * 3. `export default class MyService { constructor(ctx) ... }` 类服务插件
 * 4. `export default function(ctx) { ... }` 函数式插件
 */
export function unwrapPluginExports(mod: PluginModuleLike, fallbackName = 'anonymous-plugin'): PluginDefinition {
  if (typeof mod === 'function') {
    if (isClassConstructor(mod)) {
      const Ctor = mod
      const pluginName = Ctor.name || fallbackName
      return {
        name: pluginName,
        inject: Ctor.inject,
        apply(ctx: MiniContext) {
          const instance = new Ctor(ctx)
          instance.start?.()
          if (Ctor.serviceKey) {
            ctx.provide(Ctor.serviceKey, instance)
          }
          return () => {
            instance.stop?.()
          }
        },
      }
    }
    return {
      name: mod.name || fallbackName,
      apply(ctx: MiniContext) {
        return mod(ctx)
      },
    }
  }

  if (typeof mod === 'object' && mod !== null) {
    const rec = mod as {
      default?: unknown
      apply?: unknown
      name?: string
      inject?: readonly string[]
      provides?: readonly string[]
    }

    if (rec.default !== undefined && rec.default !== mod) {
      return unwrapPluginExports(rec.default as PluginModuleLike, rec.name ?? fallbackName)
    }

    if (typeof rec.apply === 'function') {
      return {
        name: rec.name ?? fallbackName,
        inject: rec.inject,
        provides: rec.provides,
        apply(ctx: MiniContext) {
          return (rec.apply as (ctx: MiniContext) => void | Disposer)(ctx)
        },
      }
    }
  }

  throw new Error(`无法解包插件模块 "${fallbackName}"：缺少 default 或 apply 导出`)
}

// ===================== 4. 显式 ctx.get 与可追踪影子 Proxy 对比 =====================

/** 影子访问记录 */
export interface ShadowAccessRecord {
  key: string
  via: 'explicit-get' | 'shadow-proxy'
  found: boolean
}

/** 对比演示结果 */
export interface ShadowVsExplicitResult {
  explicitValue: unknown
  shadowValue: unknown
  trace: ShadowAccessRecord[]
  summary: string
}

/** 兼容 MiniContext 的 Proxy 属性读取与标准 `ctx.get(key)` 显式读取 */
function readContextService(ctx: MiniContext, key: string): unknown {
  const maybeGet = (ctx as unknown as { get?: (k: string) => unknown }).get
  if (typeof maybeGet === 'function') {
    return maybeGet.call(ctx, key)
  }
  return ctx.hasService(key) ? (ctx as unknown as Record<string, unknown>)[key] : undefined
}

/**
 * 演示 Cordis 中 `ctx.get(key)` 显式读取与可追踪影子代理（shadow proxy）的差异。
 * - `ctx.get(key)` 语义清晰、无魔法隐式依赖，推荐用于生产插件；
 * - 影子代理可在动态排障时拦截属性读取并写入 `trace`，方便诊断缺失依赖。
 */
export function createShadowVsExplicitDemo(ctx: MiniContext, key: string): ShadowVsExplicitResult {
  const trace: ShadowAccessRecord[] = []

  const explicitValue = readContextService(ctx, key)
  trace.push({
    key,
    via: 'explicit-get',
    found: explicitValue !== undefined,
  })

  const shadowProxy = new Proxy<Record<string, unknown>>(
    {},
    {
      get(_target, prop) {
        if (typeof prop === 'symbol') return undefined
        const val = readContextService(ctx, prop)
        trace.push({
          key: prop,
          via: 'shadow-proxy',
          found: val !== undefined,
        })
        return val
      },
    },
  )

  const shadowValue = shadowProxy[key]
  const summary =
    explicitValue !== undefined
      ? `服务 "${key}" 已就绪：explicit 与 shadow 读取一致，shadow 额外记录了可追踪访问轨迹。`
      : `服务 "${key}" 尚未提供：shadowProxy 在访问瞬间捕获缺失键，可用于 HMR 启动诊断。`

  return {
    explicitValue,
    shadowValue,
    trace,
    summary,
  }
}

// ===================== 5. 文件驱动 HMR 协调器 =====================

/** 待人工重启或延迟处理的模块原因 */
export type PendingModuleReason = 'host-module' | 'unmanaged-plugin' | 'module-comparison'

/** 无法安全原地热重载、需报告的待处理模块 */
export interface PendingModule {
  url: string
  reason: PendingModuleReason
}

/** 协调器输出的重启原因 */
export type RestartReason = 'module-comparison' | 'package-moved'

/** `ProfileReconciler.reconcile()` 的完整返回结构 */
export interface ReconcileResult {
  warnings: string[]
  pending: PendingModule[]
  restartReason?: RestartReason
}

/** 被协调器追踪的模块描述 */
export interface TrackedModuleEntry {
  /** 模块绝对路径或 file URL */
  url: string
  /** 是否属于宿主核心模块（改动必须重启进程） */
  isHostModule?: boolean
  /** 是否由当前插件内核托管（未托管模块无法安全卸载） */
  managed?: boolean
  /** 该模块隶属的包名，用于检测 `package-moved` */
  packageName?: string
  /** 当前已知内容指纹（初始化时自动计算） */
  hash?: string
  /** 该模块导出结构版本号（变化时触发 `module-comparison`） */
  exportVersion?: string
}

/** 协调器配置 */
export interface ProfileReconcilerOptions {
  modules: TrackedModuleEntry[]
  /** 可选：显式指定某个包已迁移路径，触发 `package-moved` 重启判定 */
  packageRootSnapshot?: Record<string, string>
}

function hashFileSafe(filePath: string): string | null {
  try {
    const content = fs.readFileSync(filePath)
    return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16)
  } catch {
    return null
  }
}

function normalizeUrlToPath(url: string): string {
  if (url.startsWith('file://')) {
    return new URL(url).pathname
  }
  return path.resolve(url)
}

/**
 * 真实文件驱动的 Profile HMR 协调器。
 *
 * 工作流程：
 * 1. 构造时为每个受追踪模块记录初始 SHA-256 指纹与包位置快照；
 * 2. 每次调用 `reconcile(nextOptions?)` 时重新读取磁盘文件计算指纹；
 * 3. 若宿主核心模块变更 -> 加入 `pending(host-module)` 并给出警告；
 * 4. 若未托管插件变更 -> 加入 `pending(unmanaged-plugin)` 并给出警告；
 * 5. 若导出签名/版本变化导致模块实例不可比对 -> 加入 `pending(module-comparison)`，设置 `restartReason = 'module-comparison'`；
 * 6. 若同一包根路径发生迁移 -> 设置 `restartReason = 'package-moved'`。
 */
export class ProfileReconciler {
  private entries = new Map<string, TrackedModuleEntry & { lastHash: string | null }>()
  private packageRoots: Record<string, string>

  constructor(options: ProfileReconcilerOptions) {
    this.packageRoots = { ...(options.packageRootSnapshot ?? {}) }
    for (const entry of options.modules) {
      const filePath = normalizeUrlToPath(entry.url)
      this.entries.set(entry.url, {
        ...entry,
        lastHash: entry.hash ?? hashFileSafe(filePath),
      })
    }
  }

  /**
   * 执行一次协调扫描。
   * 可传入更新后的 `nextModules` 或 `nextPackageRoots` 以模拟包迁移与模块结构变更。
   */
  reconcile(update?: {
    nextModules?: TrackedModuleEntry[]
    nextPackageRoots?: Record<string, string>
  }): ReconcileResult {
    const warnings: string[] = []
    const pending: PendingModule[] = []
    let restartReason: RestartReason | undefined

    // 检测包目录是否发生迁移（例如 workspace 软链重指向）
    if (update?.nextPackageRoots) {
      for (const [pkg, nextRoot] of Object.entries(update.nextPackageRoots)) {
        const prevRoot = this.packageRoots[pkg]
        if (prevRoot && prevRoot !== nextRoot) {
          warnings.push(`包 "${pkg}" 路径发生迁移: ${prevRoot} -> ${nextRoot}，必须重启进程。`)
          restartReason = 'package-moved'
        }
      }
      this.packageRoots = { ...update.nextPackageRoots }
    }

    const incomingMap = new Map<string, TrackedModuleEntry>()
    for (const m of update?.nextModules ?? []) {
      incomingMap.set(m.url, m)
    }

    for (const [url, prev] of this.entries.entries()) {
      const incoming = incomingMap.get(url)
      const filePath = normalizeUrlToPath(url)
      const currentHash = incoming?.hash ?? hashFileSafe(filePath)
      const exportChanged =
        incoming?.exportVersion !== undefined &&
        prev.exportVersion !== undefined &&
        incoming.exportVersion !== prev.exportVersion

      const fileChanged = currentHash !== null && prev.lastHash !== null && currentHash !== prev.lastHash
      const appeared = prev.lastHash === null && currentHash !== null

      if (!fileChanged && !appeared && !exportChanged) continue

      prev.lastHash = currentHash
      if (incoming?.exportVersion !== undefined) {
        prev.exportVersion = incoming.exportVersion
      }

      if (prev.isHostModule) {
        pending.push({ url, reason: 'host-module' })
        warnings.push(`宿主核心模块变更 (${path.basename(filePath)})，跳过热重载并等待进程重启。`)
        continue
      }

      if (prev.managed === false) {
        pending.push({ url, reason: 'unmanaged-plugin' })
        warnings.push(`未托管插件变更 (${path.basename(filePath)})，无法自动卸载，已列入待处理队列。`)
        continue
      }

      if (exportChanged) {
        pending.push({ url, reason: 'module-comparison' })
        warnings.push(`模块导出结构变化 (${path.basename(filePath)})，需要重启以重建模块比对基线。`)
        if (!restartReason) restartReason = 'module-comparison'
      }
    }

    return restartReason ? { warnings, pending, restartReason } : { warnings, pending }
  }
}
