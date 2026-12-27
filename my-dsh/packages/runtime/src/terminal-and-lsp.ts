import { spawn } from 'node:child_process'
import * as path from 'node:path'
import ts from 'typescript'

export interface ShellRunOptions {
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  readonly signal?: AbortSignal
}

export interface ShellRunResult {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly durationMs: number
}

/**
 * 在独立进程组中执行 shell 命令：
 * 超时或取消时通过负 PID（`-pid`）向整个进程组发送终止信号，避免孤儿孙进程残留。
 */
export class ShellExecutor {
  public async run(command: string, options: ShellRunOptions = {}): Promise<ShellRunResult> {
    const start = Date.now()
    const maxBytes = options.maxOutputBytes ?? 128 * 1024
    const timeoutMs = options.timeoutMs ?? 30_000

    return new Promise<ShellRunResult>((resolve) => {
      const child = spawn('/bin/sh', ['-c', command], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let stdoutBytes = 0
      let stderrBytes = 0
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let timedOut = false
      let aborted = false
      let settled = false

      const killGroup = (sig: NodeJS.Signals): void => {
        if (child.pid === undefined) return
        try {
          process.kill(-child.pid, sig)
        } catch {
          try {
            child.kill(sig)
          } catch {
            // 进程已退出时忽略 ESRCH
          }
        }
      }

      const timer = setTimeout(() => {
        timedOut = true
        killGroup('SIGTERM')
        setTimeout(() => killGroup('SIGKILL'), 200).unref()
      }, timeoutMs)
      timer.unref()

      const onAbort = (): void => {
        aborted = true
        killGroup('SIGTERM')
        setTimeout(() => killGroup('SIGKILL'), 200).unref()
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes >= maxBytes) return
        const slice = chunk.subarray(0, maxBytes - stdoutBytes)
        stdoutChunks.push(slice)
        stdoutBytes += slice.byteLength
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBytes >= maxBytes) return
        const slice = chunk.subarray(0, maxBytes - stderrBytes)
        stderrChunks.push(slice)
        stderrBytes += slice.byteLength
      })

      const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut,
          aborted,
          durationMs: Date.now() - start,
        })
      }

      child.on('error', (err) => {
        stderrChunks.push(Buffer.from(err.message, 'utf8'))
        finish(null, null)
      })
      child.on('close', (code, signal) => finish(code, signal))
    })
  }
}

export interface TerminalSessionState {
  readonly id: string
  cwd: string
  env: Record<string, string>
  history: string[]
}

/**
 * 有状态终端会话服务：在多条命令间维护 cwd、环境变量与历史记录。
 */
export class TerminalSessionService {
  private seq = 0
  private readonly executor: ShellExecutor
  private readonly sessions = new Map<string, TerminalSessionState>()

  constructor(executor: ShellExecutor = new ShellExecutor()) {
    this.executor = executor
  }

  public create(initialCwd: string, initialEnv: Record<string, string> = {}): TerminalSessionState {
    this.seq += 1
    const state: TerminalSessionState = {
      id: `term-${this.seq}`,
      cwd: path.resolve(initialCwd),
      env: { ...initialEnv },
      history: [],
    }
    this.sessions.set(state.id, state)
    return state
  }

  public get(id: string): TerminalSessionState | undefined {
    return this.sessions.get(id)
  }

  public async exec(id: string, command: string, timeoutMs?: number): Promise<ShellRunResult> {
    const session = this.sessions.get(id)
    if (!session) {
      throw new Error(`终端会话 "${id}" 不存在`)
    }
    session.history.push(command)

    const marker = '__DSH_PWD__='
    const wrapped = `${command}\n__DSH_EXIT__=$?\nprintf "\\n${marker}%s\\n" "$PWD"\nexit $__DSH_EXIT__`
    const result = await this.executor.run(wrapped, {
      cwd: session.cwd,
      env: { ...process.env, ...session.env },
      timeoutMs,
    })

    const idx = result.stdout.lastIndexOf(marker)
    if (idx >= 0) {
      const pwdLine = result.stdout.slice(idx + marker.length).trim().split('\n')[0]
      if (pwdLine && pwdLine.length > 0) {
        session.cwd = pwdLine
      }
      return {
        ...result,
        stdout: result.stdout.slice(0, idx).replace(/\n$/, ''),
      }
    }
    return result
  }

  public close(id: string): boolean {
    return this.sessions.delete(id)
  }
}

export type JobStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface JobRecord {
  readonly id: string
  readonly command: string
  readonly cwd: string
  readonly startedAt: number
  status: JobStatus
  result?: ShellRunResult
}

/**
 * 后台作业服务：管理异步启动、查询、等待与取消长耗时进程组任务。
 */
export class JobService {
  private seq = 0
  private readonly executor: ShellExecutor
  private readonly jobs = new Map<string, JobRecord>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly promises = new Map<string, Promise<ShellRunResult>>()

  constructor(executor: ShellExecutor = new ShellExecutor()) {
    this.executor = executor
  }

  public start(command: string, options: { readonly cwd: string; readonly timeoutMs?: number }): JobRecord {
    this.seq += 1
    const id = `job-${this.seq}`
    const controller = new AbortController()
    const record: JobRecord = {
      id,
      command,
      cwd: options.cwd,
      startedAt: Date.now(),
      status: 'running',
    }
    this.jobs.set(id, record)
    this.controllers.set(id, controller)

    const p = this.executor
      .run(command, {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        signal: controller.signal,
      })
      .then((res) => {
        record.result = res
        if (res.aborted) {
          record.status = 'cancelled'
        } else if (res.exitCode === 0) {
          record.status = 'completed'
        } else {
          record.status = 'failed'
        }
        this.controllers.delete(id)
        return res
      })

    this.promises.set(id, p)
    return record
  }

  public get(id: string): JobRecord | undefined {
    return this.jobs.get(id)
  }

  public list(): readonly JobRecord[] {
    return [...this.jobs.values()]
  }

  public cancel(id: string): boolean {
    const controller = this.controllers.get(id)
    if (!controller) return false
    controller.abort()
    return true
  }

  public async wait(id: string): Promise<ShellRunResult | undefined> {
    const p = this.promises.get(id)
    if (!p) return undefined
    return p
  }
}

export interface LspDiagnostic {
  readonly file: string
  readonly line: number
  readonly character: number
  readonly code: number
  readonly category: 'error' | 'warning' | 'suggestion' | 'message'
  readonly message: string
}

/**
 * 基于 `ts.createLanguageService` 的轻量 TypeScript 编译器 LSP 提供者：
 * 维护内存虚拟文件覆盖层，提供实时语法/语义诊断与悬浮类型摘要。
 */
export class TypeScriptCompilerLspProvider {
  private readonly files = new Map<string, { content: string; version: number }>()
  private readonly service: ts.LanguageService

  constructor(compilerOptions?: ts.CompilerOptions) {
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      ...compilerOptions,
    }

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...this.files.keys()],
      getScriptVersion: (fileName) => {
        const entry = this.files.get(path.resolve(fileName))
        return entry ? String(entry.version) : '0'
      },
      getScriptSnapshot: (fileName) => {
        const resolved = path.resolve(fileName)
        const entry = this.files.get(resolved)
        if (entry) {
          return ts.ScriptSnapshot.fromString(entry.content)
        }
        if (ts.sys.fileExists(resolved)) {
          const text = ts.sys.readFile(resolved)
          if (text !== undefined) {
            return ts.ScriptSnapshot.fromString(text)
          }
        }
        return undefined
      },
      getCurrentDirectory: () => process.cwd(),
      getCompilationSettings: () => options,
      getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
      fileExists: (fileName) => this.files.has(path.resolve(fileName)) || ts.sys.fileExists(fileName),
      readFile: (fileName) => this.files.get(path.resolve(fileName))?.content ?? ts.sys.readFile(fileName),
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
    }

    this.service = ts.createLanguageService(host, ts.createDocumentRegistry())
  }

  public updateFile(fileName: string, content: string): void {
    const resolved = path.resolve(fileName)
    const prev = this.files.get(resolved)
    this.files.set(resolved, { content, version: (prev?.version ?? 0) + 1 })
  }

  public removeFile(fileName: string): void {
    this.files.delete(path.resolve(fileName))
  }

  public getDiagnostics(fileName: string): readonly LspDiagnostic[] {
    const resolved = path.resolve(fileName)
    const raw = [
      ...this.service.getSyntacticDiagnostics(resolved),
      ...this.service.getSemanticDiagnostics(resolved),
    ]

    return raw.map((d) => {
      const start = d.start ?? 0
      const pos = d.file ? d.file.getLineAndCharacterOfPosition(start) : { line: 0, character: 0 }
      const category: LspDiagnostic['category'] =
        d.category === ts.DiagnosticCategory.Error
          ? 'error'
          : d.category === ts.DiagnosticCategory.Warning
            ? 'warning'
            : d.category === ts.DiagnosticCategory.Suggestion
              ? 'suggestion'
              : 'message'

      return {
        file: resolved,
        line: pos.line + 1,
        character: pos.character + 1,
        code: d.code,
        category,
        message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
      }
    })
  }

  public getHoverText(fileName: string, line: number, character: number): string | undefined {
    const resolved = path.resolve(fileName)
    const sourceFile = this.service.getProgram()?.getSourceFile(resolved)
    if (!sourceFile) return undefined
    const pos = sourceFile.getPositionOfLineAndCharacter(Math.max(0, line - 1), Math.max(0, character - 1))
    const info = this.service.getQuickInfoAtPosition(resolved, pos)
    if (!info) return undefined
    return ts.displayPartsToString(info.displayParts)
  }

  public dispose(): void {
    this.service.dispose()
  }
}
