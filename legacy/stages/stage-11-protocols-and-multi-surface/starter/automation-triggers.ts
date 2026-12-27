/**
 * Stage 11 Starter · 自动化触发层骨架（TDD 练习）
 * 请依次实现：parseCron / nextCronTime、ScheduleService、WebhookRuntime、GitHubWebhookAdapter。
 */

export interface ParsedCronField {
  values: Set<number>
  wildcard: boolean
}

export interface ParsedCron {
  raw: string
  minute: ParsedCronField
  hour: ParsedCronField
  dom: ParsedCronField
  month: ParsedCronField
  dow: ParsedCronField
}

export function parseCron(_expression: string): ParsedCron {
  throw new Error('TODO: implement parseCron')
}

export function nextCronTime(
  _expression: string | ParsedCron,
  _from: Date | number,
  _timeZone = 'UTC',
  _maxScanDays = 732,
): Date {
  throw new Error('TODO: implement nextCronTime')
}

export type ScheduleTiming =
  | { kind: 'after'; delayMs: number }
  | { kind: 'at'; timestamp: number }
  | { kind: 'every'; intervalMs: number }
  | { kind: 'daily'; hour: number; minute: number; timeZone?: string }
  | { kind: 'weekly'; dayOfWeek: number; hour: number; minute: number; timeZone?: string }
  | { kind: 'cron'; expression: string; timeZone?: string }

export type ScheduleDeliveryTarget = 'session' | 'new_once' | 'new'

export interface ScheduleRecord {
  id: string
  name: string
  timing: ScheduleTiming
  target: ScheduleDeliveryTarget
  targetSessionId?: string
  payload: unknown
  enabled: boolean
  nextRunAt: number | null
  lastRunAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ScheduleDeliveryEntry {
  deliveryId: string
  scheduleId: string
  scheduleName: string
  target: ScheduleDeliveryTarget
  targetSessionId?: string
  scheduledFor: number
  deliveredAt: number
  missedCount: number
  payload: unknown
}

export class ScheduleConflictError extends Error {
  readonly code = 'schedule_conflict' as const
  constructor(scheduleId: string, expectedUpdatedAt: number, actualUpdatedAt: number) {
    super(`schedule_conflict: "${scheduleId}" expected ${expectedUpdatedAt}, got ${actualUpdatedAt}`)
    this.name = 'ScheduleConflictError'
  }
}

export class ScheduleService {
  create(_input: {
    id?: string
    name: string
    timing: ScheduleTiming
    target: ScheduleDeliveryTarget
    targetSessionId?: string
    payload?: unknown
    enabled?: boolean
  }): ScheduleRecord {
    throw new Error('TODO: implement ScheduleService.create')
  }

  update(
    _id: string,
    _expectedUpdatedAt: number,
    _patch: Partial<Pick<ScheduleRecord, 'name' | 'timing' | 'target' | 'targetSessionId' | 'payload' | 'enabled'>>,
  ): ScheduleRecord {
    throw new Error('TODO: implement ScheduleService.update')
  }

  async runDue(_atMs?: number): Promise<ScheduleDeliveryEntry[]> {
    throw new Error('TODO: implement ScheduleService.runDue')
  }

  dispose(): void {
    throw new Error('TODO: implement ScheduleService.dispose')
  }
}

export interface VerifiedWebhookDelivery {
  readonly id: string
  readonly provider: string
  readonly event: string
  readonly receivedAt: number
  readonly headers: Readonly<Record<string, string>>
  readonly payload: unknown
}

export interface WebhookRule {
  id: string
  provider?: string
  event?: string
  handler: (delivery: VerifiedWebhookDelivery, signal: AbortSignal) => Promise<void> | void
}

export class WebhookRuntime {
  register(_rule: WebhookRule): () => Promise<void> {
    throw new Error('TODO: implement WebhookRuntime.register')
  }

  dispatch(_delivery: VerifiedWebhookDelivery): number {
    throw new Error('TODO: implement WebhookRuntime.dispatch')
  }

  async disposeAll(): Promise<void> {
    throw new Error('TODO: implement WebhookRuntime.disposeAll')
  }
}

export function verifyGitHubSignature(
  _rawBody: Buffer,
  _secret: string,
  _signatureHeader: string | undefined,
): boolean {
  throw new Error('TODO: implement verifyGitHubSignature')
}

export class GitHubWebhookAdapter {
  constructor(_options: { secret: string; runtime: WebhookRuntime }) {}

  async start(_port = 0, _host = '127.0.0.1'): Promise<{ url: string; port: number }> {
    throw new Error('TODO: implement GitHubWebhookAdapter.start')
  }

  async close(): Promise<void> {
    throw new Error('TODO: implement GitHubWebhookAdapter.close')
  }
}
