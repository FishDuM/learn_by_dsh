/**
 * Stage 11 Starter · 协议枢纽骨架（TDD 练习）
 * 请依次实现：StatefulPtcRuntime、McpStreamableHttpServer/Client、AcpSubprocessBridge。
 */

import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'

export type PtcProgramFormat = 'function-body' | 'repl' | 'scoped-repl' | 'script'

export interface PtcRunSandbox {
  mode: 'none' | 'vm-isolated' | 'restricted'
  denied: boolean
  enforcement: 'enforced' | 'advisory' | 'unavailable'
}

export interface PtcDispatchAuditEntry {
  type: 'tool/ptc-dispatch'
  runId: string
  stepIndex: number
  toolName: string
  input: unknown
  output?: unknown
  error?: string
  ok: boolean
  durationMs: number
  timestamp: number
}

export type PtcToolHandler = (input: unknown) => Promise<unknown> | unknown

export interface PtcRunOptions {
  stateOwner?: object
  programFormat?: PtcProgramFormat
  timeoutMs?: number
  sandboxMode?: PtcRunSandbox['mode']
  tools?: Record<string, PtcToolHandler>
  onDispatch?: (entry: PtcDispatchAuditEntry) => void
}

export interface PtcRunResult {
  runId: string
  programFormat: PtcProgramFormat
  value: unknown
  logs: string[]
  sandbox: PtcRunSandbox
  auditTrace: PtcDispatchAuditEntry[]
  stateful: boolean
}

export class StatefulPtcRuntime {
  get activeOwnerCount(): number {
    throw new Error('TODO: implement StatefulPtcRuntime.activeOwnerCount')
  }

  hasState(_owner: object): boolean {
    throw new Error('TODO: implement StatefulPtcRuntime.hasState')
  }

  release(_owner: object): boolean {
    throw new Error('TODO: implement StatefulPtcRuntime.release')
  }

  getAuditLog(): PtcDispatchAuditEntry[] {
    throw new Error('TODO: implement StatefulPtcRuntime.getAuditLog')
  }

  clearAuditLog(): void {
    throw new Error('TODO: implement StatefulPtcRuntime.clearAuditLog')
  }

  async run(_code: string, _options: PtcRunOptions = {}): Promise<PtcRunResult> {
    throw new Error('TODO: implement StatefulPtcRuntime.run')
  }
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema?: Record<string, unknown>
  handler: (args: Record<string, unknown>) => Promise<unknown> | unknown
}

export interface McpResourceDefinition {
  uri: string
  name: string
  description?: string
  mimeType?: string
  read: () => Promise<string> | string
}

export interface McpPromptDefinition {
  name: string
  description: string
  arguments?: Array<{ name: string; description?: string; required?: boolean }>
  render: (args: Record<string, string>) => Promise<{
    description?: string
    messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>
  }> | {
    description?: string
    messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>
  }
}

export class McpStreamableHttpServer {
  registerTool(_def: McpToolDefinition): this {
    throw new Error('TODO: implement McpStreamableHttpServer.registerTool')
  }

  registerResource(_def: McpResourceDefinition): this {
    throw new Error('TODO: implement McpStreamableHttpServer.registerResource')
  }

  registerPrompt(_def: McpPromptDefinition): this {
    throw new Error('TODO: implement McpStreamableHttpServer.registerPrompt')
  }

  async start(_port = 0, _host = '127.0.0.1'): Promise<{ url: string; port: number }> {
    throw new Error('TODO: implement McpStreamableHttpServer.start')
  }

  async close(): Promise<void> {
    throw new Error('TODO: implement McpStreamableHttpServer.close')
  }
}

export class McpStreamableHttpClient {
  constructor(_endpointUrl: string) {}

  async request<T = unknown>(
    _method: string,
    _params?: Record<string, unknown>,
    _options?: { preferSse?: boolean },
  ): Promise<T> {
    throw new Error('TODO: implement McpStreamableHttpClient.request')
  }
}

export async function disposeAcpChild(
  _child: ChildProcessByStdio<Writable, Readable, Readable>,
  _options?: { gracePeriodMs?: number },
): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; forced: boolean }> {
  throw new Error('TODO: implement disposeAcpChild')
}

export class AcpSubprocessBridge {
  constructor(_scriptPath: string) {}

  get isRunning(): boolean {
    throw new Error('TODO: implement AcpSubprocessBridge.isRunning')
  }

  async start(): Promise<void> {
    throw new Error('TODO: implement AcpSubprocessBridge.start')
  }

  async request<T = unknown>(_method: string, _params?: Record<string, unknown>, _timeoutMs = 5000): Promise<T> {
    throw new Error('TODO: implement AcpSubprocessBridge.request')
  }

  async dispose(_gracePeriodMs = 1500): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; forced: boolean }> {
    throw new Error('TODO: implement AcpSubprocessBridge.dispose')
  }
}
