/**
 * Stage 11 Starter · dsh 多端平台骨架（TDD 练习）
 */

export type SlotCardinality = 'single' | 'multiple'

export interface SlotDeclaration {
  slotId: string
  ownerPlugin: string
  cardinality: SlotCardinality
  scope: string
  description?: string
}

export interface SlotContribution<T = unknown> {
  id: string
  slotId: string
  ownerPlugin: string
  scope: string
  priority: number
  order: number
  value: T
}

export class SlotRegistry {
  declareSlot(_decl: SlotDeclaration): () => void {
    throw new Error('TODO: implement SlotRegistry.declareSlot')
  }

  contribute<T>(_input: {
    id: string
    slotId: string
    ownerPlugin: string
    scope?: string
    priority?: number
    value: T
  }): () => void {
    throw new Error('TODO: implement SlotRegistry.contribute')
  }

  resolve<T = unknown>(_slotId: string, _scope?: string): SlotContribution<T>[] {
    throw new Error('TODO: implement SlotRegistry.resolve')
  }
}

export interface RawSessionLogEntry {
  id: string
  type: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'system'
  text?: string
  toolName?: string
  input?: unknown
  output?: unknown
  durationMs?: number
  timestamp: number
}

export interface ChatViewModel {
  surface: 'ui-chat'
  bubbles: Array<{ bubbleId: string; role: 'user' | 'assistant'; content: string; timestamp: number }>
  messageCount: number
}

export interface TrajectoryViewModel {
  surface: 'ui-trajectory'
  steps: Array<{ stepId: string; index: number; kind: string; label: string; durationMs: number; timestamp: number }>
  totalToolCalls: number
  totalDurationMs: number
}

export function buildChatView(_entries: RawSessionLogEntry[]): ChatViewModel {
  throw new Error('TODO: implement buildChatView')
}

export function buildTrajectoryView(_entries: RawSessionLogEntry[]): TrajectoryViewModel {
  throw new Error('TODO: implement buildTrajectoryView')
}

export type DshProfileName = 'web' | 'cli' | 'desktop' | 'sdk' | 'sdk-minimal'

export class DshLauncher {
  constructor(_options: { profile: DshProfileName; patches?: Array<Record<string, unknown>> }) {}

  dumpConfig(): { profile: DshProfileName; model: string } {
    throw new Error('TODO: implement DshLauncher.dumpConfig')
  }

  async dispose(): Promise<void> {
    throw new Error('TODO: implement DshLauncher.dispose')
  }
}
