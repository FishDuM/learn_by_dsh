/**
 * 阶段 12 练习骨架：统一 my-dsh 运行时（starter/unified-runtime.ts）
 *
 * 请参考本阶段教程，将 Stages 1–11 焊接到同一个 `MiniContext` 根宿主中。
 */

import type { Disposer, MiniContext, PluginDefinition } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import type { DshProfileName } from '../../stage-11-protocols-and-multi-surface/capstone/dsh-platform.ts'

export interface StarterUnifiedDshOptions {
  readonly profile?: DshProfileName
  readonly workspaceDir?: string
  readonly persistDir?: string
  readonly patchYaml?: string
}

export interface StarterRunPromptResult {
  readonly reply: string
  readonly persistedPath: string
  readonly unreadCount: number
}

export interface StarterUnifiedDshInstance {
  readonly ctx: MiniContext
  readonly profile: DshProfileName
  dumpConfig(): string
  useExtension(plugin: PluginDefinition): Disposer
  executeSlashCommand(input: string): Promise<{ handled: boolean; output: string }>
  runPrompt(prompt: string): Promise<StarterRunPromptResult>
  dispose(): Promise<void>
}

export async function createStarterUnifiedDsh(
  _options: StarterUnifiedDshOptions = {},
): Promise<StarterUnifiedDshInstance> {
  throw new Error('TODO: 请按本阶段教程完成实现')
}
