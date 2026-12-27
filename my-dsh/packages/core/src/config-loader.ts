/**
 * 插件导出解包（复现并修复 Postmortem 0001）、分层 YAML 子集配置合成与类型化设置注册表。
 */

import type { PluginDefinition } from './context.ts'

/** 解包后的插件导出结果。 */
export interface UnwrappedPluginExport {
  readonly plugin: PluginDefinition
  /** 若原始模块采用 default 导出且静默丢失了顶层 `inject`，此处记录告警信息。 */
  readonly recoveredFromDefaultDrop: boolean
  readonly warning?: string
}

export interface UnwrapPluginOptions {
  /**
   * 复现 Postmortem 0001 的错误行为：仅取 `mod.default` 而不合并命名空间 `inject`。
   * 默认 `false`（启用安全修复逻辑）。
   */
  reproducePostmortem0001?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (!value.every((item): item is string => typeof item === 'string')) return undefined
  return [...value]
}

/**
 * 解包插件模块导出，修复 **Postmortem 0001**。
 *
 * 背景：当插件同时使用 `export const inject = ['db']` 与 `export default function apply(ctx) {}` 时，
 * 若加载器只取 `mod.default`，会静默丢失模块命名空间上的 `inject` 与 `name`，
 * 导致插件在依赖尚未注册前被提前激活并触发运行时空指针。
 */
export function unwrapPluginExports(
  rawModule: unknown,
  options?: UnwrapPluginOptions,
): UnwrappedPluginExport {
  if (typeof rawModule === 'function') {
    const fn = rawModule as PluginDefinition['apply'] & {
      name?: string
      inject?: unknown
    }
    return {
      plugin: {
        name: fn.name || 'anonymous-plugin',
        inject: toStringArray(fn.inject) ?? [],
        apply: fn,
      },
      recoveredFromDefaultDrop: false,
    }
  }

  if (!isRecord(rawModule)) {
    throw new TypeError('无效的插件导出：期望函数或对象模块')
  }

  const namespaceInject = toStringArray(rawModule['inject'])
  const namespaceName = typeof rawModule['name'] === 'string' ? rawModule['name'] : undefined
  const defaultExport = rawModule['default']

  // 处理双层 default（常见于 CJS/ESM 互操作包装）
  const candidate =
    isRecord(defaultExport) && 'default' in defaultExport ? defaultExport['default'] : defaultExport

  if (options?.reproducePostmortem0001 === true) {
    if (typeof candidate === 'function') {
      const fn = candidate as PluginDefinition['apply'] & { name?: string; inject?: unknown }
      return {
        plugin: {
          name: fn.name || 'anonymous-plugin',
          inject: toStringArray(fn.inject) ?? [],
          apply: fn,
        },
        recoveredFromDefaultDrop: false,
      }
    }
    if (isRecord(candidate) && typeof candidate['apply'] === 'function') {
      return {
        plugin: {
          name: typeof candidate['name'] === 'string' ? candidate['name'] : 'anonymous-plugin',
          inject: toStringArray(candidate['inject']) ?? [],
          apply: candidate['apply'] as PluginDefinition['apply'],
        },
        recoveredFromDefaultDrop: false,
      }
    }
  }

  if (typeof candidate === 'function') {
    const fn = candidate as PluginDefinition['apply'] & { name?: string; inject?: unknown }
    const defaultInject = toStringArray(fn.inject)
    const droppedInject = defaultInject === undefined && namespaceInject !== undefined && namespaceInject.length > 0
    const mergedInject = Array.from(new Set([...(namespaceInject ?? []), ...(defaultInject ?? [])]))

    return {
      plugin: {
        name: namespaceName ?? (fn.name || 'anonymous-plugin'),
        inject: mergedInject,
        apply: fn,
      },
      recoveredFromDefaultDrop: droppedInject,
      ...(droppedInject
        ? {
            warning: `Postmortem 0001 告警：default 导出未携带 inject，已从命名空间恢复 [${namespaceInject.join(', ')}]`,
          }
        : {}),
    }
  }

  if (isRecord(candidate) && typeof candidate['apply'] === 'function') {
    const objInject = toStringArray(candidate['inject'])
    const droppedInject = objInject === undefined && namespaceInject !== undefined && namespaceInject.length > 0
    const mergedInject = Array.from(new Set([...(namespaceInject ?? []), ...(objInject ?? [])]))
    const name =
      (typeof candidate['name'] === 'string' ? candidate['name'] : undefined) ??
      namespaceName ??
      'anonymous-plugin'

    return {
      plugin: {
        name,
        inject: mergedInject,
        apply: candidate['apply'] as PluginDefinition['apply'],
      },
      recoveredFromDefaultDrop: droppedInject,
      ...(droppedInject
        ? {
            warning: `Postmortem 0001 告警：default 对象未携带 inject，已从命名空间恢复 [${namespaceInject.join(', ')}]`,
          }
        : {}),
    }
  }

  if (typeof rawModule['apply'] === 'function') {
    return {
      plugin: {
        name: namespaceName ?? 'anonymous-plugin',
        inject: namespaceInject ?? [],
        apply: rawModule['apply'] as PluginDefinition['apply'],
      },
      recoveredFromDefaultDrop: false,
    }
  }

  throw new TypeError('无效的插件导出：未找到可执行的 apply 函数或 default 导出')
}

// ---------------------------------------------------------------------------
// 零依赖 YAML 子集解析器与分层配置合成
// ---------------------------------------------------------------------------

interface YamlLine {
  indent: number
  text: string
}

function parseScalar(raw: string): unknown {
  const value = raw.trim()
  if (value === '' || value === 'null' || value === '~') return null
  if (value === 'true') return true
  if (value === 'false') return false

  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1)
  }

  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (inner === '') return []
    return inner.split(',').map((item) => parseScalar(item))
  }

  if (/^-?\d+(\.\d+)?$/.test(value)) {
    return Number(value)
  }

  return value
}

function stripInlineComment(line: string): string {
  let quote: string | undefined
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote !== undefined) {
      if (ch === quote && line[i - 1] !== '\\') {
        quote = undefined
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

function tokenizeYamlLines(input: string): YamlLine[] {
  const result: YamlLine[] = []
  const rawLines = input.split(/\r?\n/)
  for (const rawLine of rawLines) {
    const stripped = stripInlineComment(rawLine)
    if (stripped.trim() === '') continue
    let indent = 0
    while (indent < stripped.length && stripped[indent] === ' ') {
      indent++
    }
    result.push({ indent, text: stripped.slice(indent) })
  }
  return result
}

function splitKeyValue(text: string): [string, string] | undefined {
  const colonIdx = text.indexOf(':')
  if (colonIdx === -1) return undefined
  const next = text[colonIdx + 1]
  if (next !== undefined && next !== ' ' && next !== '\t') return undefined
  const key = text.slice(0, colonIdx).trim()
  const rest = text.slice(colonIdx + 1).trim()
  return [key, rest]
}

function parseBlock(
  lines: readonly YamlLine[],
  startIndex: number,
  baseIndent: number,
): { value: unknown; nextIndex: number } {
  const first = lines[startIndex]
  if (first === undefined) {
    return { value: {}, nextIndex: startIndex }
  }

  if (first.text.startsWith('- ') || first.text === '-') {
    const arr: unknown[] = []
    let i = startIndex
    while (i < lines.length) {
      const line = lines[i]
      if (line === undefined || line.indent < baseIndent) break
      if (line.indent > baseIndent) break
      if (!line.text.startsWith('- ') && line.text !== '-') break

      const afterDash = line.text === '-' ? '' : line.text.slice(2).trim()
      if (afterDash === '') {
        const nextLine = lines[i + 1]
        if (nextLine !== undefined && nextLine.indent > baseIndent) {
          const child = parseBlock(lines, i + 1, nextLine.indent)
          arr.push(child.value)
          i = child.nextIndex
        } else {
          arr.push(null)
          i++
        }
      } else {
        const kv = splitKeyValue(afterDash)
        if (kv !== undefined) {
          const obj: Record<string, unknown> = {}
          const [k, v] = kv
          const itemIndent = baseIndent + 2
          if (v === '') {
            const nextLine = lines[i + 1]
            if (nextLine !== undefined && nextLine.indent > itemIndent) {
              const child = parseBlock(lines, i + 1, nextLine.indent)
              obj[k] = child.value
              i = child.nextIndex
            } else {
              obj[k] = {}
              i++
            }
          } else {
            obj[k] = parseScalar(v)
            i++
          }
          // 继续读取同一列表项下的其余键值对
          while (i < lines.length) {
            const sub = lines[i]
            if (sub === undefined || sub.indent < itemIndent) break
            if (sub.indent > itemIndent) break
            const subKv = splitKeyValue(sub.text)
            if (subKv === undefined) break
            const [sk, sv] = subKv
            if (sv === '') {
              const nextLine = lines[i + 1]
              if (nextLine !== undefined && nextLine.indent > itemIndent) {
                const child = parseBlock(lines, i + 1, nextLine.indent)
                obj[sk] = child.value
                i = child.nextIndex
              } else {
                obj[sk] = {}
                i++
              }
            } else {
              obj[sk] = parseScalar(sv)
              i++
            }
          }
          arr.push(obj)
        } else {
          arr.push(parseScalar(afterDash))
          i++
        }
      }
    }
    return { value: arr, nextIndex: i }
  }

  const obj: Record<string, unknown> = {}
  let i = startIndex
  while (i < lines.length) {
    const line = lines[i]
    if (line === undefined || line.indent < baseIndent) break
    if (line.indent > baseIndent) {
      throw new SyntaxError(`YAML 子集解析错误：意外的缩进 "${line.text}"`)
    }
    const kv = splitKeyValue(line.text)
    if (kv === undefined) {
      throw new SyntaxError(`YAML 子集解析错误：期望键值对，收到 "${line.text}"`)
    }
    const [key, rest] = kv
    if (rest === '') {
      const nextLine = lines[i + 1]
      if (nextLine !== undefined && nextLine.indent > baseIndent) {
        const child = parseBlock(lines, i + 1, nextLine.indent)
        obj[key] = child.value
        i = child.nextIndex
      } else {
        obj[key] = {}
        i++
      }
    } else {
      obj[key] = parseScalar(rest)
      i++
    }
  }
  return { value: obj, nextIndex: i }
}

/** 解析轻量 YAML 子集文本为对象。 */
export function parseYamlSubset(text: string): Record<string, unknown> {
  const lines = tokenizeYamlLines(text)
  const first = lines[0]
  if (first === undefined) return {}
  const parsed = parseBlock(lines, 0, first.indent)
  if (!isRecord(parsed.value)) {
    throw new SyntaxError('YAML 顶层必须是映射对象')
  }
  return parsed.value
}

export type ConfigLayerKind = 'profile' | 'bundle' | 'patch'

export interface ConfigLayer {
  readonly kind: ConfigLayerKind
  readonly name: string
  readonly source: string | Record<string, unknown>
}

export interface ComposedConfig {
  readonly data: Record<string, unknown>
  /** 每个叶子路径最终由哪个层覆盖，例如 `"llm.model" -> "patch:local-dev"`。 */
  readonly sources: Record<string, string>
  readonly layerOrder: readonly string[]
}

function deepMergeWithProvenance(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
  layerLabel: string,
  sources: Record<string, string>,
  prefix: string,
): void {
  for (const [key, value] of Object.entries(patch)) {
    const fullPath = prefix === '' ? key : `${prefix}.${key}`
    const existing = target[key]
    if (isRecord(value)) {
      const nextTarget = isRecord(existing) ? existing : {}
      target[key] = nextTarget
      if (Object.keys(value).length === 0) {
        sources[fullPath] = layerLabel
      } else {
        deepMergeWithProvenance(nextTarget, value, layerLabel, sources, fullPath)
      }
    } else {
      target[key] = structuredClone(value)
      sources[fullPath] = layerLabel
    }
  }
}

/**
 * 按顺序合成多层配置（`profile` → `bundle` → `patch`）。
 * 后层覆盖前层，对象执行深合并，数组与标量执行替换。
 */
export function composeConfig(layers: readonly ConfigLayer[]): ComposedConfig {
  const data: Record<string, unknown> = {}
  const sources: Record<string, string> = {}
  const layerOrder: string[] = []

  for (const layer of layers) {
    const label = `${layer.kind}:${layer.name}`
    layerOrder.push(label)
    const obj =
      typeof layer.source === 'string'
        ? parseYamlSubset(layer.source)
        : (structuredClone(layer.source) as Record<string, unknown>)
    deepMergeWithProvenance(data, obj, label, sources, '')
  }

  return { data, sources, layerOrder }
}

function formatScalarYaml(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    if (value === '' || /[:#\n]/.test(value) || value.trim() !== value) {
      return JSON.stringify(value)
    }
    return value
  }
  return JSON.stringify(value)
}

function dumpValue(
  value: Record<string, unknown>,
  sources: Record<string, string>,
  indent: number,
  prefix: string,
  includeProvenance: boolean,
  lines: string[],
): void {
  const pad = ' '.repeat(indent)
  const keys = Object.keys(value).sort()
  for (const key of keys) {
    const entry = value[key]
    const fullPath = prefix === '' ? key : `${prefix}.${key}`
    if (isRecord(entry)) {
      lines.push(`${pad}${key}:`)
      dumpValue(entry, sources, indent + 2, fullPath, includeProvenance, lines)
    } else if (Array.isArray(entry)) {
      const origin = includeProvenance ? sources[fullPath] : undefined
      const comment = origin !== undefined ? ` # from ${origin}` : ''
      lines.push(`${pad}${key}:${comment}`)
      for (const item of entry) {
        lines.push(`${pad}  - ${formatScalarYaml(item)}`)
      }
    } else {
      const origin = includeProvenance ? sources[fullPath] : undefined
      const comment = origin !== undefined ? ` # from ${origin}` : ''
      lines.push(`${pad}${key}: ${formatScalarYaml(entry)}${comment}`)
    }
  }
}

/**
 * 将合成后的配置输出为确定性、带来源注释的 YAML 文本，便于排障与快照比对。
 */
export function dumpComposedConfig(
  composed: ComposedConfig,
  options?: { includeProvenance?: boolean },
): string {
  const lines: string[] = []
  const includeProvenance = options?.includeProvenance ?? true
  if (includeProvenance && composed.layerOrder.length > 0) {
    lines.push(`# layers: ${composed.layerOrder.join(' -> ')}`)
  }
  dumpValue(composed.data, composed.sources, 0, '', includeProvenance, lines)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 类型化设置注册表
// ---------------------------------------------------------------------------

export interface SettingDefinition<T> {
  readonly defaultValue: T
  readonly description?: string
  /** 若校验失败请返回错误消息字符串，合法则返回 `undefined`。 */
  readonly validate?: (value: T) => string | undefined
}

export type SettingSchema<TShape extends Record<string, unknown>> = {
  readonly [K in keyof TShape]: SettingDefinition<TShape[K]>
}

export type SettingChangeListener<T> = (next: T, prev: T) => void

/**
 * 类型化设置注册表。
 * 支持默认值、写前校验、`Object.is` 去重以及按字段/全局变更监听。
 */
export class SettingsRegistry<TShape extends Record<string, unknown>> {
  private readonly schema: SettingSchema<TShape>
  private readonly values = new Map<keyof TShape, unknown>()
  private readonly keyListeners = new Map<keyof TShape, Set<SettingChangeListener<unknown>>>()
  private readonly anyListeners = new Set<(key: keyof TShape, next: unknown, prev: unknown) => void>()

  constructor(schema: SettingSchema<TShape>, initial?: Partial<TShape>) {
    this.schema = schema
    for (const key of Object.keys(schema) as Array<keyof TShape>) {
      const def = schema[key]
      this.values.set(key, structuredClone(def.defaultValue))
    }
    if (initial !== undefined) {
      for (const key of Object.keys(initial) as Array<keyof TShape>) {
        if (key in schema && initial[key] !== undefined) {
          this.set(key, initial[key] as TShape[typeof key])
        }
      }
    }
  }

  get<K extends keyof TShape>(key: K): TShape[K] {
    return this.values.get(key) as TShape[K]
  }

  set<K extends keyof TShape>(key: K, value: TShape[K]): void {
    const def = this.schema[key]
    if (def === undefined) {
      throw new Error(`未注册的设置项: "${String(key)}"`)
    }
    if (def.validate !== undefined) {
      const err = def.validate(value)
      if (err !== undefined) {
        throw new Error(`设置项 "${String(key)}" 校验失败: ${err}`)
      }
    }
    const prev = this.values.get(key) as TShape[K]
    if (Object.is(prev, value)) {
      return
    }
    this.values.set(key, value)

    const listeners = this.keyListeners.get(key)
    if (listeners !== undefined) {
      for (const listener of listeners) {
        listener(value, prev)
      }
    }
    for (const listener of this.anyListeners) {
      listener(key, value, prev)
    }
  }

  reset<K extends keyof TShape>(key: K): void {
    const def = this.schema[key]
    this.set(key, structuredClone(def.defaultValue))
  }

  getAll(): TShape {
    const snapshot: Record<string, unknown> = {}
    for (const [k, v] of this.values.entries()) {
      snapshot[String(k)] = structuredClone(v)
    }
    return snapshot as TShape
  }

  onChange<K extends keyof TShape>(key: K, listener: SettingChangeListener<TShape[K]>): () => void {
    let set = this.keyListeners.get(key)
    if (set === undefined) {
      set = new Set()
      this.keyListeners.set(key, set)
    }
    const wrapped = listener as SettingChangeListener<unknown>
    set.add(wrapped)
    return () => {
      set?.delete(wrapped)
    }
  }

  onAnyChange(listener: (key: keyof TShape, next: unknown, prev: unknown) => void): () => void {
    this.anyListeners.add(listener)
    return () => {
      this.anyListeners.delete(listener)
    }
  }
}
