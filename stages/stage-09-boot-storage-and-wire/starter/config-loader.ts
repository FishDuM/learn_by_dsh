/**
 * 阶段 9 Starter 骨架 1：YAML 配置解析、Profile 合成与 HMR 协调器
 * 请按教程要求补全每个标有 TODO 的函数与方法实现。
 */

import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'

export type YamlScalar = string | number | boolean | null
export type YamlValue = YamlScalar | YamlObject | YamlArray
export interface YamlObject {
  [key: string]: YamlValue
}
export type YamlArray = YamlValue[]

export class YamlParseError extends Error {
  readonly line: number
  readonly source: string
  constructor(message: string, line: number, source: string) {
    super(`YAML 解析错误 (第 ${line} 行): ${message}`)
    this.name = 'YamlParseError'
    this.line = line
    this.source = source
  }
}

export interface PluginEntryConfig {
  name: string
  enabled?: boolean
  config?: YamlObject
  moduleUrl?: string
}

export interface DshBundleConfig {
  name: string
  version?: string
  defaults?: YamlObject
  plugins?: PluginEntryConfig[]
}

export interface DshProfileConfig {
  name: string
  version?: string
  bundles?: string[]
  env?: Record<string, string>
  plugins?: PluginEntryConfig[]
  settings?: YamlObject
}

export interface ComposedProfileConfig {
  profile: string
  version: string
  bundles: string[]
  env: Record<string, string>
  settings: YamlObject
  plugins: PluginEntryConfig[]
}

export interface ComposeProfileInput {
  profile: DshProfileConfig
  bundles?: DshBundleConfig[]
  cordisYaml?: string | YamlObject
  patchYaml?: string | YamlObject
}

export type PendingModuleReason = 'host-module' | 'unmanaged-plugin' | 'module-comparison'
export interface PendingModule {
  url: string
  reason: PendingModuleReason
}
export type RestartReason = 'module-comparison' | 'package-moved'
export interface ReconcileResult {
  warnings: string[]
  pending: PendingModule[]
  restartReason?: RestartReason
}

export function parseYaml(_input: string): YamlValue {
  throw new Error('TODO: 请按阶段 9 教程完成实现')
}

export function composeProfileConfig(_input: ComposeProfileInput): ComposedProfileConfig {
  throw new Error('TODO: 请按阶段 9 教程完成实现')
}

export function dumpComposedConfig(_composed: ComposedProfileConfig): string {
  throw new Error('TODO: 请按阶段 9 教程完成实现')
}

export function unwrapPluginExports(
  _mod: PluginDefinition | { default?: unknown; apply?: unknown } | ((ctx: MiniContext) => void | Disposer),
): PluginDefinition {
  throw new Error('TODO: 请按阶段 9 教程完成实现')
}

export class ProfileReconciler {
  constructor(_options: { modules: { url: string; isHostModule?: boolean; managed?: boolean; exportVersion?: string }[] }) {
    // 骨架构造函数
  }

  reconcile(): ReconcileResult {
    throw new Error('TODO: 请按阶段 9 教程完成实现')
  }
}
