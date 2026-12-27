import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * 权限预设等级：
 * - strict: 所有写入与命令执行都需要显式批准
 * - balanced: 工作区内常规读写自动放行，删除/命令执行/越界操作需批准
 * - autonomous: 允许在安全底线内自动执行大部分工具调用
 *
 * 注意：无论选择哪个预设，都无法绕过单调安全底线（Postmortem 0002）。
 */
export type PermissionPreset = 'strict' | 'balanced' | 'autonomous'

export type ToolEffect = 'read' | 'write' | 'exec' | 'network' | 'meta'

export type ToolCallSource = 'model' | 'ptc' | 'js' | 'subagent' | 'system'

export interface PermissionPolicy {
  readonly preset: PermissionPreset
  readonly autoApproveRead: boolean
  readonly autoApproveWrite: boolean
  readonly autoApproveExec: boolean
  readonly autoApproveNetwork: boolean
  readonly allowSecretAccess: false
  readonly allowOutsideWorkspace: false
}

export const PermissionPresets: Readonly<Record<PermissionPreset, PermissionPolicy>> = {
  strict: {
    preset: 'strict',
    autoApproveRead: true,
    autoApproveWrite: false,
    autoApproveExec: false,
    autoApproveNetwork: false,
    allowSecretAccess: false,
    allowOutsideWorkspace: false,
  },
  balanced: {
    preset: 'balanced',
    autoApproveRead: true,
    autoApproveWrite: true,
    autoApproveExec: false,
    autoApproveNetwork: false,
    allowSecretAccess: false,
    allowOutsideWorkspace: false,
  },
  autonomous: {
    preset: 'autonomous',
    autoApproveRead: true,
    autoApproveWrite: true,
    autoApproveExec: true,
    autoApproveNetwork: false,
    allowSecretAccess: false,
    allowOutsideWorkspace: false,
  },
}

/**
 * 白名单字段 schema 定义（零依赖轻量校验器）。
 */
export type FieldSchema =
  | {
      type: 'string'
      required?: boolean
      enum?: readonly string[]
      minLength?: number
      maxLength?: number
    }
  | {
      type: 'number'
      required?: boolean
      integer?: boolean
      min?: number
      max?: number
    }
  | {
      type: 'boolean'
      required?: boolean
    }
  | {
      type: 'array'
      required?: boolean
      items: FieldSchema
      maxItems?: number
    }
  | {
      type: 'object'
      required?: boolean
      properties: Record<string, FieldSchema>
      additionalProperties?: false
    }

export interface ToolSchema {
  readonly properties: Record<string, FieldSchema>
  readonly required?: readonly string[]
  readonly additionalProperties?: false
}

export interface ToolExecutionContext {
  readonly workspaceRoot: string
  readonly callId: string
  readonly source: ToolCallSource
  readonly preset: PermissionPreset
  readonly signal?: AbortSignal
  readonly readBeforeEditGuard: ReadBeforeEditGuard
  readonly spillStore: SpillStore
}

export interface ToolDefinition<TArgs extends Record<string, unknown> = Record<string, unknown>, TResult = unknown> {
  readonly name: string
  readonly description: string
  readonly effect: ToolEffect
  /**
   * 标记工具是否可以与其他安全工具并行执行；
   * 若为 false，则在流水线调度时作为独占屏障执行。
   */
  readonly concurrencySafe: boolean
  readonly schema: ToolSchema
  /**
   * 可选钩子：从参数中提取将被访问的文件路径列表，供单调安全底线与 Read-Before-Edit 校验使用。
   */
  readonly extractPaths?: (args: TArgs) => readonly string[]
  /**
   * 可选钩子：若工具为覆盖写或编辑操作，返回必须先读过再改的路径。
   */
  readonly extractEditPaths?: (args: TArgs) => readonly string[]
  readonly execute: (args: TArgs, ctx: ToolExecutionContext) => Promise<TResult> | TResult
}

/**
 * 定义一个受类型约束的工具对象。
 */
export function defineTool<TArgs extends Record<string, unknown>, TResult = unknown>(
  def: ToolDefinition<TArgs, TResult>,
): ToolDefinition<TArgs, TResult> {
  return Object.freeze({ ...def })
}

export interface SchemaValidationIssue {
  readonly path: string
  readonly message: string
}

export type SchemaValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly issues: readonly SchemaValidationIssue[] }

function validateField(
  fieldPath: string,
  value: unknown,
  schema: FieldSchema,
  issues: SchemaValidationIssue[],
): void {
  if (schema.type === 'string') {
    if (typeof value !== 'string') {
      issues.push({ path: fieldPath, message: `期望 string，实际为 ${typeof value}` })
      return
    }
    if (schema.enum && !schema.enum.includes(value)) {
      issues.push({ path: fieldPath, message: `值 "${value}" 不在允许枚举 [${schema.enum.join(', ')}] 内` })
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push({ path: fieldPath, message: `长度不能小于 ${schema.minLength}` })
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      issues.push({ path: fieldPath, message: `长度不能大于 ${schema.maxLength}` })
    }
    return
  }

  if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issues.push({ path: fieldPath, message: `期望有限 number，实际为 ${typeof value}` })
      return
    }
    if (schema.integer && !Number.isInteger(value)) {
      issues.push({ path: fieldPath, message: `期望整数，实际为 ${value}` })
    }
    if (schema.min !== undefined && value < schema.min) {
      issues.push({ path: fieldPath, message: `数值不能小于 ${schema.min}` })
    }
    if (schema.max !== undefined && value > schema.max) {
      issues.push({ path: fieldPath, message: `数值不能大于 ${schema.max}` })
    }
    return
  }

  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') {
      issues.push({ path: fieldPath, message: `期望 boolean，实际为 ${typeof value}` })
    }
    return
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      issues.push({ path: fieldPath, message: `期望 array，实际为 ${typeof value}` })
      return
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      issues.push({ path: fieldPath, message: `数组元素数不能超过 ${schema.maxItems}` })
    }
    for (let i = 0; i < value.length; i += 1) {
      validateField(`${fieldPath}[${i}]`, value[i], schema.items, issues)
    }
    return
  }

  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      issues.push({ path: fieldPath, message: '期望 object' })
      return
    }
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (!(key in schema.properties)) {
        issues.push({ path: `${fieldPath}.${key}`, message: `白名单外未知字段 "${key}"` })
      }
    }
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      const propValue = record[key]
      if (propValue === undefined) {
        if (propSchema.required) {
          issues.push({ path: `${fieldPath}.${key}`, message: '缺少必填字段' })
        }
        continue
      }
      validateField(`${fieldPath}.${key}`, propValue, propSchema, issues)
    }
  }
}

/**
 * 严格白名单参数校验器：
 * 默认拒绝任何未在 schema.properties 中声明的字段，避免原型污染或隐藏开关透传。
 */
export function validateToolArgs(schema: ToolSchema, rawArgs: unknown): SchemaValidationResult {
  if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
    return { ok: false, issues: [{ path: '$', message: '工具参数必须是普通对象' }] }
  }

  const args = rawArgs as Record<string, unknown>
  const issues: SchemaValidationIssue[] = []

  // 白名单检查：拒绝未声明的额外字段
  for (const key of Object.keys(args)) {
    if (!(key in schema.properties)) {
      issues.push({ path: key, message: `白名单外未知字段 "${key}"` })
    }
  }

  const requiredSet = new Set(schema.required ?? [])
  for (const [key, fieldSchema] of Object.entries(schema.properties)) {
    const val = args[key]
    if (val === undefined) {
      if (requiredSet.has(key) || fieldSchema.required) {
        issues.push({ path: key, message: '缺少必填字段' })
      }
      continue
    }
    validateField(key, val, fieldSchema, issues)
  }

  return issues.length === 0 ? { ok: true } : { ok: false, issues }
}

/**
 * Postmortem 0002 单调安全底线：
 * 敏感凭证与路径边界规则属于不可降级的硬底线。
 * 无论调用来源是 js/ptc 还是 preset 为 autonomous，都只能收紧权限，绝不能放宽或禁用这些保护。
 */
const SECRET_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env($|\..+)/i,
  /^id_rsa(\.pub)?$/i,
  /^id_ed25519(\.pub)?$/i,
  /^id_ecdsa(\.pub)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^credentials(\.json)?$/i,
]

const SECRET_DIR_SEGMENTS: readonly string[] = ['.ssh', '.gnupg', '.aws']

export interface GuardDecision {
  readonly allowed: boolean
  readonly code?: 'PATH_OUTSIDE_WORKSPACE' | 'SECRET_PATH_BLOCKED' | 'GUARD_OVERRIDE_DENIED'
  readonly reason?: string
}

export interface MonotonicGuardInput {
  readonly workspaceRoot: string
  readonly paths: readonly string[]
  readonly source: ToolCallSource
  readonly preset: PermissionPreset
  /**
   * 若调用方尝试通过元数据关闭安全底线，将触发单调拒绝。
   */
  readonly requestedDisableGuard?: boolean
}

export function isSecretPath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, '/')
  const segments = normalized.split('/').filter((seg) => seg.length > 0)
  for (const seg of segments) {
    if (SECRET_DIR_SEGMENTS.includes(seg.toLowerCase())) {
      return true
    }
  }
  const base = path.posix.basename(normalized)
  return SECRET_BASENAME_PATTERNS.some((pattern) => pattern.test(base))
}

function normalizeForContainment(inputPath: string): string {
  const resolved = path.resolve(inputPath)
  try {
    return fs.realpathSync(resolved)
  } catch {
    // 目标文件尚不存在时，尽量解析其最近存在的父目录以防符号链接逃逸
    const parent = path.dirname(resolved)
    const base = path.basename(resolved)
    try {
      return path.join(fs.realpathSync(parent), base)
    } catch {
      return resolved
    }
  }
}

export function evaluateMonotonicGuard(input: MonotonicGuardInput): GuardDecision {
  if (input.requestedDisableGuard === true) {
    return {
      allowed: false,
      code: 'GUARD_OVERRIDE_DENIED',
      reason: `来源 "${input.source}"（预设 "${input.preset}"）尝试关闭安全底线，已被单调守卫拒绝`,
    }
  }

  const rootReal = normalizeForContainment(input.workspaceRoot)

  for (const rawPath of input.paths) {
    const resolved = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(input.workspaceRoot, rawPath)
    const realTarget = normalizeForContainment(resolved)
    const rel = path.relative(rootReal, realTarget)

    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return {
        allowed: false,
        code: 'PATH_OUTSIDE_WORKSPACE',
        reason: `路径 "${rawPath}" 超出工作区边界 "${rootReal}"`,
      }
    }

    if (isSecretPath(rawPath) || isSecretPath(rel) || isSecretPath(realTarget)) {
      return {
        allowed: false,
        code: 'SECRET_PATH_BLOCKED',
        reason: `路径 "${rawPath}" 命中敏感凭证保护规则（来源 "${input.source}" 与预设 "${input.preset}" 均不可绕过）`,
      }
    }
  }

  return { allowed: true }
}

/**
 * 计算文件内容的 SHA-256 摘要，用于 Read-Before-Edit 乐观校验。
 */
export function sha256Content(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

export interface ReadBeforeEditCheckResult {
  readonly ok: boolean
  readonly code?: 'FILE_NOT_READ' | 'FILE_STALE_HASH'
  readonly reason?: string
}

/**
 * Read-Before-Edit 哈希守卫：
 * 要求对已存在文件的编辑或覆写必须先经过读取并记录哈希；若磁盘内容已变化，则拒绝写入以避免静默覆盖。
 */
export class ReadBeforeEditGuard {
  private readonly hashes = new Map<string, string>()

  private keyFor(filePath: string): string {
    return normalizeForContainment(filePath)
  }

  public recordRead(filePath: string, content: string | Buffer): string {
    const hash = sha256Content(content)
    this.hashes.set(this.keyFor(filePath), hash)
    return hash
  }

  public recordReadFromDisk(filePath: string): string {
    const content = fs.readFileSync(filePath)
    return this.recordRead(filePath, content)
  }

  public verifyBeforeEdit(filePath: string): ReadBeforeEditCheckResult {
    const resolved = path.resolve(filePath)
    if (!fs.existsSync(resolved)) {
      // 新建文件不需要预先读取
      return { ok: true }
    }
    const key = this.keyFor(resolved)
    const recorded = this.hashes.get(key)
    if (recorded === undefined) {
      return {
        ok: false,
        code: 'FILE_NOT_READ',
        reason: `文件 "${filePath}" 尚未被读取，禁止盲目编辑`,
      }
    }
    const currentHash = sha256Content(fs.readFileSync(resolved))
    if (currentHash !== recorded) {
      return {
        ok: false,
        code: 'FILE_STALE_HASH',
        reason: `文件 "${filePath}" 磁盘内容已变更（期望 ${recorded.slice(0, 12)}，实际 ${currentHash.slice(0, 12)}），请重新读取`,
      }
    }
    return { ok: true }
  }

  public clear(): void {
    this.hashes.clear()
  }
}

export interface SpillResult {
  readonly spilled: boolean
  readonly inlineText: string
  readonly totalBytes: number
  readonly spillPath?: string
  readonly spillId?: string
}

/**
 * SpillStore：当工具输出超过内联阈值时，将完整内容落盘并返回紧凑摘要与引用路径，避免上下文窗口被大输出占满。
 */
export class SpillStore {
  private readonly dir: string
  private readonly maxInlineBytes: number

  constructor(options: { readonly dir: string; readonly maxInlineBytes?: number }) {
    this.dir = options.dir
    this.maxInlineBytes = options.maxInlineBytes ?? 4096
  }

  public storeIfOversized(rawOutput: unknown): SpillResult {
    const text = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput, null, 2)
    const buf = Buffer.from(text, 'utf8')
    if (buf.byteLength <= this.maxInlineBytes) {
      return {
        spilled: false,
        inlineText: text,
        totalBytes: buf.byteLength,
      }
    }

    fs.mkdirSync(this.dir, { recursive: true })
    const id = `spill-${sha256Content(buf).slice(0, 16)}`
    const filePath = path.join(this.dir, `${id}.txt`)
    fs.writeFileSync(filePath, buf)

    const previewBytes = Math.min(this.maxInlineBytes, Math.max(256, Math.floor(this.maxInlineBytes * 0.6)))
    const preview = buf.subarray(0, previewBytes).toString('utf8')
    const inlineText = `${preview}\n...[输出已截断，共 ${buf.byteLength} 字节，完整内容见 ${filePath}]`

    return {
      spilled: true,
      inlineText,
      totalBytes: buf.byteLength,
      spillPath: filePath,
      spillId: id,
    }
  }
}

export interface ToolCallRequest {
  readonly callId: string
  readonly name: string
  readonly args: Record<string, unknown>
  readonly source?: ToolCallSource
  readonly requestedDisableGuard?: boolean
}

export type ToolErrorCode =
  | 'TOOL_NOT_FOUND'
  | 'SCHEMA_VALIDATION_FAILED'
  | 'GUARD_BLOCKED'
  | 'PERMISSION_DENIED'
  | 'READ_BEFORE_EDIT_BLOCKED'
  | 'EXECUTION_ERROR'
  | 'ABORTED'

export interface ToolCallOutcome {
  readonly callId: string
  readonly name: string
  readonly ok: boolean
  readonly output?: unknown
  readonly spill?: SpillResult
  readonly errorCode?: ToolErrorCode
  readonly errorMessage?: string
  readonly durationMs: number
  readonly stepsCompleted: readonly string[]
}

export type ApprovalCallback = (req: {
  readonly tool: ToolDefinition
  readonly args: Record<string, unknown>
  readonly policy: PermissionPolicy
  readonly source: ToolCallSource
}) => Promise<boolean> | boolean

export interface ToolPipelineOptions {
  readonly workspaceRoot: string
  readonly preset?: PermissionPreset
  readonly maxInlineBytes?: number
  readonly spillDir: string
  readonly onApproval?: ApprovalCallback
  readonly readBeforeEditGuard?: ReadBeforeEditGuard
}

/**
 * 6 步受保护工具执行流水线：
 * 1. 工具查找
 * 2. 白名单 Schema 校验
 * 3. 单调安全底线校验（Postmortem 0002）
 * 4. 权限预设与 Read-Before-Edit 校验
 * 5. 工具执行（支持并行安全池与独占屏障调度）
 * 6. 输出治理（SpillStore 溢出落盘与结构化封装）
 */
export class ToolPipeline {
  private readonly tools = new Map<string, ToolDefinition<Record<string, unknown>, unknown>>()
  private readonly workspaceRoot: string
  private preset: PermissionPreset
  private readonly onApproval?: ApprovalCallback
  public readonly readBeforeEditGuard: ReadBeforeEditGuard
  public readonly spillStore: SpillStore

  constructor(options: ToolPipelineOptions) {
    this.workspaceRoot = options.workspaceRoot
    this.preset = options.preset ?? 'balanced'
    this.onApproval = options.onApproval
    this.readBeforeEditGuard = options.readBeforeEditGuard ?? new ReadBeforeEditGuard()
    this.spillStore = new SpillStore({
      dir: options.spillDir,
      maxInlineBytes: options.maxInlineBytes,
    })
  }

  public register<TArgs extends Record<string, unknown>, TResult>(tool: ToolDefinition<TArgs, TResult>): void {
    this.tools.set(tool.name, tool as unknown as ToolDefinition<Record<string, unknown>, unknown>)
  }

  public get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  public list(): readonly ToolDefinition[] {
    return [...this.tools.values()]
  }

  public setPreset(preset: PermissionPreset): void {
    this.preset = preset
  }

  public getPreset(): PermissionPreset {
    return this.preset
  }

  private isAutoApproved(effect: ToolEffect, policy: PermissionPolicy): boolean {
    switch (effect) {
      case 'read':
      case 'meta':
        return policy.autoApproveRead
      case 'write':
        return policy.autoApproveWrite
      case 'exec':
        return policy.autoApproveExec
      case 'network':
        return policy.autoApproveNetwork
    }
  }

  public async execute(request: ToolCallRequest, signal?: AbortSignal): Promise<ToolCallOutcome> {
    const start = Date.now()
    const stepsCompleted: string[] = []
    const source: ToolCallSource = request.source ?? 'model'

    // 步骤 1：查找工具
    const tool = this.tools.get(request.name)
    if (!tool) {
      return {
        callId: request.callId,
        name: request.name,
        ok: false,
        errorCode: 'TOOL_NOT_FOUND',
        errorMessage: `未注册工具 "${request.name}"`,
        durationMs: Date.now() - start,
        stepsCompleted,
      }
    }
    stepsCompleted.push('lookup')

    // 步骤 2：白名单 Schema 校验
    const validation = validateToolArgs(tool.schema, request.args)
    if (!validation.ok) {
      const msg = validation.issues.map((i) => `${i.path}: ${i.message}`).join('; ')
      return {
        callId: request.callId,
        name: request.name,
        ok: false,
        errorCode: 'SCHEMA_VALIDATION_FAILED',
        errorMessage: msg,
        durationMs: Date.now() - start,
        stepsCompleted,
      }
    }
    stepsCompleted.push('validate')

    // 步骤 3：单调安全底线校验（Postmortem 0002）
    const accessedPaths = tool.extractPaths ? tool.extractPaths(request.args) : []
    const editPaths = tool.extractEditPaths ? tool.extractEditPaths(request.args) : []
    const guardDecision = evaluateMonotonicGuard({
      workspaceRoot: this.workspaceRoot,
      paths: [...accessedPaths, ...editPaths],
      source,
      preset: this.preset,
      requestedDisableGuard: request.requestedDisableGuard,
    })
    if (!guardDecision.allowed) {
      return {
        callId: request.callId,
        name: request.name,
        ok: false,
        errorCode: 'GUARD_BLOCKED',
        errorMessage: guardDecision.reason ?? guardDecision.code,
        durationMs: Date.now() - start,
        stepsCompleted,
      }
    }
    stepsCompleted.push('monotonic-guard')

    // 步骤 4：权限预设与 Read-Before-Edit 校验
    const policy = PermissionPresets[this.preset]
    if (!this.isAutoApproved(tool.effect, policy)) {
      const approved = this.onApproval
        ? await this.onApproval({ tool, args: request.args, policy, source })
        : false
      if (!approved) {
        return {
          callId: request.callId,
          name: request.name,
          ok: false,
          errorCode: 'PERMISSION_DENIED',
          errorMessage: `预设 "${this.preset}" 下工具 "${tool.name}" (${tool.effect}) 未获批准`,
          durationMs: Date.now() - start,
          stepsCompleted,
        }
      }
    }

    for (const editPath of editPaths) {
      const resolvedEdit = path.isAbsolute(editPath)
        ? editPath
        : path.resolve(this.workspaceRoot, editPath)
      const rbe = this.readBeforeEditGuard.verifyBeforeEdit(resolvedEdit)
      if (!rbe.ok) {
        return {
          callId: request.callId,
          name: request.name,
          ok: false,
          errorCode: 'READ_BEFORE_EDIT_BLOCKED',
          errorMessage: rbe.reason ?? rbe.code,
          durationMs: Date.now() - start,
          stepsCompleted,
        }
      }
    }
    stepsCompleted.push('permission')

    // 步骤 5：执行工具
    if (signal?.aborted) {
      return {
        callId: request.callId,
        name: request.name,
        ok: false,
        errorCode: 'ABORTED',
        errorMessage: '工具调用在执行前已取消',
        durationMs: Date.now() - start,
        stepsCompleted,
      }
    }

    let rawOutput: unknown
    try {
      rawOutput = await tool.execute(request.args, {
        workspaceRoot: this.workspaceRoot,
        callId: request.callId,
        source,
        preset: this.preset,
        signal,
        readBeforeEditGuard: this.readBeforeEditGuard,
        spillStore: this.spillStore,
      })
    } catch (err) {
      return {
        callId: request.callId,
        name: request.name,
        ok: false,
        errorCode: 'EXECUTION_ERROR',
        errorMessage: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - start,
        stepsCompleted,
      }
    }
    stepsCompleted.push('execute')

    // 步骤 6：输出溢出处理与结果封装
    const spill = this.spillStore.storeIfOversized(rawOutput)
    stepsCompleted.push('spill')

    return {
      callId: request.callId,
      name: request.name,
      ok: true,
      output: rawOutput,
      spill,
      durationMs: Date.now() - start,
      stepsCompleted,
    }
  }

  /**
   * 并发调度器：
   * 连续的 concurrencySafe 工具被合批进入并行安全池并发执行；
   * 遇到非 concurrencySafe 工具时形成独占屏障，等待前面批次完成后单独执行。
   */
  public async executeBatch(
    requests: readonly ToolCallRequest[],
    signal?: AbortSignal,
  ): Promise<readonly ToolCallOutcome[]> {
    const outcomes: ToolCallOutcome[] = []
    let safePool: ToolCallRequest[] = []

    const flushPool = async (): Promise<void> => {
      if (safePool.length === 0) return
      const batch = safePool
      safePool = []
      const results = await Promise.all(batch.map((req) => this.execute(req, signal)))
      outcomes.push(...results)
    }

    for (const req of requests) {
      const tool = this.tools.get(req.name)
      const isSafe = tool?.concurrencySafe === true
      if (isSafe) {
        safePool.push(req)
      } else {
        await flushPool()
        outcomes.push(await this.execute(req, signal))
      }
    }
    await flushPool()

    return outcomes
  }
}
