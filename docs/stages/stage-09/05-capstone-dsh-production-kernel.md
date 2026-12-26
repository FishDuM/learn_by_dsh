# 9.5 大作业：从零装配『DSH 生产级内核』

> **项目定位**：这是阶段 9 的综合工程。我们将前四讲亲手拆解的四大生产级子系统——声明式 YAML 配置与 HMR 协调器、gzip 压缩代际存储与 `SessionHandle` 单写锁、`ctx.sessionProjections` 同步折叠与头部缓存、以及 DeepSeek LLM API 线协议扩展与两阶段水位线事务——全部挂载到阶段 1 的 `MiniContext` 微内核上，构建一套可直接投入多环境交付的 `ProductionKernel`。
>
> **参考实现目录**：`stages/stage-09-boot-storage-and-wire/capstone/`
> **常用命令**：`pnpm stage9:capstone`（全链路演示）｜ `pnpm stage9:cli`（命令行诊断工具）｜ `pnpm test stages/stage-09-boot-storage-and-wire/capstone/production-kernel.test.ts`（14 项验收测试）

---

## 1. 需求与架构总览

如果把阶段 1～8 比作亲手造出了一台功能齐全的引擎、变速箱和仪表盘，那么阶段 9 要做的就是给整辆车装上**生产级底盘、行车记录仪和标准车机协议**：

1. **可溯源的启动与热更新**：同一个二进制或脚本，必须能靠 `bundle → profile → cordis.yml → cordis.patch.yml` 四层声明式配置在不同环境间切换，支持 `--dump-config` 溯源，并在插件文件变动时精准判定该热重载还是提示重启。
2. **抗崩溃、可回滚的持久存储**：会话日志必须经过 gzip 压缩并按代际（`v0 / v1 / v2`）隔离；进程内强制单写租约；升级迁移时绝不覆盖或删除旧代际文件；遇到进程强杀留下的撕裂尾时保住全部连续有效前缀。
3. **单一读路径与显式缓存判定**：派生状态经 `SessionProjectionRegistry` 增量同步折叠，用 `Object.is` 拦截无效通知，隔离单投影异常，并在列表页通过 `SessionProjectionCache` 显式区分 `hit` 与 `unknown`，拒绝静默冷读。
4. **受守卫的外发协议边缘**：所有插件附加到模型请求的 HTTP 头与顶层 `dsh_*` 字段必须经过注册中心校验；插件包清单按区域设置无关的 ASCII 字典序确定性输出；增量会话日志严格走 `prepare() → HTTP 2xx → accept()` 两阶段事务；跨供应商切换时自动剥离异源 `replayState`。

### 模块分工表

| 模块 | 文件名 | 核心导出 | 对应章节 |
| :--- | :--- | :--- | :---: |
| 配置与 HMR | `config-loader.ts` | `parseYaml`、`YamlParseError`、`composeProfileConfig`、`dumpComposedConfig`、`unwrapPluginExports`、`createShadowVsExplicitDemo`、`ProfileReconciler` | 9.1 |
| 压缩代际存储 | `production-persistence.ts` | `asSessionId`、`ProductionSessionStore`、`migrateSessionToV2`、`deriveMessagesFromProductionEvents`、5 种强类型错误类 | 9.2 |
| 同步投影与缓存 | `session-projections.ts` | `SessionProjectionRegistry`、`SessionProjectionCache`、`ProjectionDefinition` | 9.3 |
| 线协议与 2PC | `wire-extensions.ts` | `DeepSeekLlmApiExtensionRegistry`、`buildDeepSeekHarnessHeaders`、`PluginPackageInventoryContributor`、`SessionLogExtensionContributor`、`ReplayStateGuard` | 9.4 |
| 内核总装 | `production-kernel.ts` | `createProductionKernel()` 及全部子模块重导出 | 9.5 |
| 命令行诊断工具 | `cli.ts` | `--dump-config`、`--profile`、`--inspect-generations`、`--demo-wire` | 9.5 |
| 全链路演示 | `demo.ts` | 串联 6 大步骤的端到端运行脚本 | 9.5 |
| 验收测试 | `production-kernel.test.ts` | 覆盖全部关键不变量的 14 个 Vitest 测试用例 | 质量门禁 |

### `createProductionKernel()` 的微内核装配拓扑

打开 `stages/stage-09-boot-storage-and-wire/capstone/production-kernel.ts`，整套装配严格践行阶段 1“万物皆插件、通过 `ctx.provide()` 暴露能力接缝”的设计哲学：

```text
MiniContext('dsh-production-kernel')
 ├── config              ──▶ composeProfileConfig(...)   (四层合成结果 + traces)
 ├── sessionStore        ──▶ new ProductionSessionStore  (gzip 代际 + 单写租约)
 ├── sessionProjections  ──▶ new SessionProjectionRegistry (Object.is + 错误隔离)
 ├── projectionCache     ──▶ new SessionProjectionCache  (显式 hit | unknown)
 ├── wireRegistry        ──▶ new DeepSeekLlmApiExtensionRegistry (命名空间守卫)
 └── replayStateGuard    ──▶ new ReplayStateGuard        (跨适配器私有态剥离)
```

同时返回句柄里还直接附带 `dumpConfig()`、`packageInventory` 与 `sessionLogExtension`，让 CLI、演示脚本或未来的 Web Studio 都能用同一个入口拿到全部生产级原语。

---

## 2. 渐进式手敲三里程碑（V1 → V2 → V3）

为了避免一上来面对两千行代码无从下手，我们把从零手敲 `ProductionKernel` 拆成三个可独立验证的里程碑。每完成一个里程碑，都建议用 starter 测试命令跑一遍验证反馈：

```bash
pnpm test:starter stages/stage-09-boot-storage-and-wire/starter
```

### 里程碑 V1：打通声明式配置、导出解包与 HMR 协调

- **目标**：让内核能从 YAML 文本和 Profile/Bundle 声明里稳定产出带溯源链的 `ComposedProfileConfig`，并具备基础热更新重启判定能力。
- **关键任务**：
  1. 在 `config-loader.ts` 中实现 `stripInlineComment()`、`parseScalar()` 与 `parseYaml()`，重点保证 Tab 缩进和未闭合引号抛出带精确 `line` 的 `YamlParseError`。
  2. 实现 `composeProfileConfig()`，锁死 `bundle → profile → cordis.yml → cordis.patch.yml` 四层优先级；对 `settings` 做递归深合并，对 `plugins` 做按 `name` 合并。
  3. 实现 `unwrapPluginExports()` 兼容默认对象、命名 `apply`、函数插件和类服务插件四种 ESM 导出风格。
  4. 实现 `ProfileReconciler`，用文件 SHA-256 指纹、导出版本号和 `packageRootSnapshot` 区分 `host-module`、`unmanaged-plugin`、`module-comparison` 和 `package-moved`。
- **阶段检查点**：运行 `pnpm test:starter stages/stage-09-boot-storage-and-wire/starter`，确认 YAML 解析、错误行号、四层合成、插件解包与 HMR 协调断言全部变绿；执行 `pnpm stage9:cli -- --dump-config --profile studio-prod` 能打印结构化配置 JSON。

### 里程碑 V2：上线压缩代际存储与同步折叠投影

- **目标**：让内核具备敢交生产用户的持久层与读模型层，同时守住单写锁、源文件保护和零误报折叠。
- **关键任务**：
  1. 在 `production-persistence.ts` 中定义品牌类型 `SessionId` / `SessionPersistenceRevision` 与五种强类型错误类（`SessionAlreadyOwnedError`、`SessionReadOnlyError`、`SessionHandleClosedError`、`SessionFormatUnsupportedError`、`SessionPersistenceCorruptionError`）。
  2. 实现 `migrateSessionToV2()` 相邻静态迁移链（`v0 → v1 → v2`），确保只读打开只在内存中迁移不写盘，写入打开通过 `.tmp` + `fs.renameSync()` 在旧文件旁边独占发布 `session.v2.jsonl.gz`。
  3. 实现 `ProductionSessionStore` 与 `SessionHandle`（支持 `await using`），接入 `batchWindowMs` 有界写后缓冲与 `flush()` 失败保留重试语义，以及 `decompressWithTornTailRecovery()` 撕裂尾恢复。
  4. 实现 `deriveMessagesFromProductionEvents()`，确认 `developer/message` 进入上下文，而 `assistant/attempt` 与 `session-log-deepseek/delivery-accepted` 被严格排除。
  5. 在 `session-projections.ts` 中实现 `SessionProjectionRegistry`（`Object.is` 引用去重、单单元异常冻结在出错前的 `seq`、`dispose()` 后已有 `reader` 保留 `lastKnown`、`summaryKeys()` 过滤 `wire.summary === false`）和 `SessionProjectionCache`（显式返回 `hit | unknown` 与 `acceptLowerFormatVersion` 兼容开关）。
- **阶段检查点**：再次运行 `pnpm test:starter stages/stage-09-boot-storage-and-wire/starter`，确认单写租约、只读不写盘、撕裂尾恢复、写失败重试、`Object.is` 去重与缓存判定全部通过；执行 `pnpm stage9:cli -- --inspect-generations` 能看到 `v2` 与 `v0` 并存。

### 里程碑 V3：接通 DeepSeek 线协议扩展并完成 `ProductionKernel` 总装

- **目标**：封死发往模型供应商的最后一道协议边界，并用 `createProductionKernel()` 把四个子系统统一挂上 `MiniContext`。
- **关键任务**：
  1. 在 `wire-extensions.ts` 中实现 `DeepSeekLlmApiExtensionRegistry`，在 `register()` 与 `buildExtendedBody()` 双重拦截非法请求头、保留头覆写、基础 body 字段冲突与缺少 `dsh_` 前缀的扩展字段。
  2. 实现 `buildDeepSeekHarnessHeaders()`（自动 `encodeURIComponent(profile)` 并串联 `subagentParentSessionId`）与 `PluginPackageInventoryContributor`（按 `(name, version?)` 去重并做区域设置无关 ASCII 排序，无版本条目排在最前）。
  3. 实现 `SessionLogExtensionContributor`：忽略分叉继承的外部 `sessionId` 水位线；按 UTF-8 字节上限从末尾向前连续切片；用 `prepare() → accept(httpStatus)` 实现仅 2xx 推进水位线的两阶段事务。
  4. 实现 `ReplayStateGuard`，确保异源适配器的 `replayState` 在切换 provider 时被显式剥离。
  5. 编写 `production-kernel.ts` 的 `createProductionKernel()`，将全部核心服务注册进 `MiniContext`，并用 `cli.ts` 和 `demo.ts` 串起完整演示。
- **阶段检查点**：运行 `pnpm test:starter stages/stage-09-boot-storage-and-wire/starter`、`pnpm test stages/stage-09-boot-storage-and-wire/capstone/production-kernel.test.ts` 与 `pnpm stage9:capstone`，全部 14 项测试与 6 步端到端演示一次性通过。

---

## 3. 验收运行命令速查

```bash
# 1. 运行全链路生产级内核演示（6 步完整闭环）
pnpm stage9:capstone

# 2. 使用命令行诊断工具分别检查配置、代际文件与线协议
pnpm stage9:cli -- --dump-config --profile studio-prod
pnpm stage9:cli -- --inspect-generations
pnpm stage9:cli -- --demo-wire --profile studio-prod

# 3. 运行阶段 9 全量单元测试（14 passed）
pnpm test stages/stage-09-boot-storage-and-wire/capstone/production-kernel.test.ts

# 4. 如果你在 starter 目录从零手敲，运行专属检查
pnpm test:starter stages/stage-09-boot-storage-and-wire/starter
```

---

## 4. 完整项目源码清单

> 本节的完整源码代码块将在执行 `pnpm docs:sync-code` 后与 `stages/stage-09-boot-storage-and-wire/capstone/` 下的真实源文件字节级同步。

---

## 5. 常见排雷指南

| 现象 | 常见原因 | 排查与解决方法 |
| :--- | :--- | :--- |
| `parseYaml()` 报第 N 行禁止 Tab 缩进 | 编辑器把缩进自动转换成了制表符 `\t` | 将 YAML 编辑器缩进改为 2 空格，并检查多行字符串块前的空白字符 |
| `open()` 抛出 `SessionAlreadyOwnedError` | 前一个写句柄忘记调用 `close()` 或在异常分支未释放 | 优先使用 `await using handle = await store.open(...)` 自动释放租约 |
| 只读打开 `v0` 会话后磁盘多出了 `v2` 文件 | 错误地在 `access === 'read'` 分支调用了 `writeGenerationFile` | 确认写入分支严格受 `options.access === 'write' && migratedFrom < 2` 保护 |
| 投影订阅者在无关事件到来时仍然被唤醒 | `apply()` 每次都构造了新对象字面量 | 当事件不影响当前投影时，必须原样返回传入的 `state` 引用以通过 `Object.is` 检查 |
| 分叉出的子会话没有上报历史之后的增量日志 | 扫描水位线时未过滤 `data.sessionId !== header.sessionId` | 确保 `getAcceptedWatermark()` 忽略父会话或其他会话 ID 的投递确认事件 |
| 跨模型重试时上游 API 返回 400 | 直接透传了上一轮异源适配器的 `replayState` | 在构造请求体前统一经 `ReplayStateGuard.sanitizeForAdapter()` 清洗 |

---

## 验收清单

- [ ] `pnpm stage9:cli -- --dump-config --profile studio-prod` 输出完整 JSON 且包含 `traces` 溯源链
- [ ] `parseYaml()` 对 Tab 缩进和未闭合引号抛出带精确 1-based 行号的 `YamlParseError`
- [ ] `ProfileReconciler` 准确区分 `host-module`、`unmanaged-plugin`、`module-comparison` 与 `package-moved`
- [ ] `ProductionSessionStore` 强制执行单写锁、只读守卫、关闭守卫与 `v0 → v1 → v2` 静态迁移链
- [ ] 只读打开旧代际文件不写盘；写入打开在原文件旁边独占发布 `session.v2.jsonl.gz` 且旧文件字节级未变
- [ ] 撕裂尾恢复保住连续有效前缀；`flush()` 写入失败时抛错并保留失败缓冲等待重试
- [ ] `SessionProjectionRegistry` 执行 `Object.is` 引用去重、单单元故障隔离、`dispose()` 后 `reader` 安全读取，且 `summaryKeys()` 排除 `wire.summary === false`
- [ ] `SessionProjectionCache` 显式返回 `hit | unknown`，支持 `acceptLowerFormatVersion` 版本兼容开关
- [ ] `DeepSeekLlmApiExtensionRegistry` 拦截非法请求头、保留头覆写与非 `dsh_` / 冲突 body 字段
- [ ] `PluginPackageInventoryContributor` 按 `(name, version?)` 去重并执行区域设置无关的 ASCII 排序（缺失 version 排最前）
- [ ] `SessionLogExtensionContributor` 忽略异源 `sessionId` 水位线，按 UTF-8 字节截取连续后缀，且仅 HTTP 2xx 时由 `accept()` 推进水位线
- [ ] `ReplayStateGuard` 仅对创建它的适配器放行 `replayState`，跨 provider 自动剥离
- [ ] `pnpm test stages/stage-09-boot-storage-and-wire/capstone/production-kernel.test.ts` 显示 `14 passed (14)`
- [ ] `pnpm stage9:capstone` 完整跑通全部 6 步演示并在 `finally` 中自动清理临时目录

---

## 7. 前沿拓展

完成阶段 9 后，你已经掌握了一套现代生产级 Agent 宿主的完整纵深：从第 0 阶段的 LLM HTTP/SSE 基础，到第 1～5 阶段的微内核、事件溯源、流式网关、受守卫工具流水线与 ReAct 循环，再到第 6～8 阶段的 Skills/MCP/PTC、多代理协作与 Web Studio/Evals，最后在阶段 9 收敛为声明式配置、压缩代际存储、同步折叠投影与受守卫的线协议边界。

如果你希望继续向真实云端分布式 Agent 平台迈进，推荐从三个方向继续打磨：

- **多租户远程持久化后端**：将 `ProductionSessionStore` 抽象为可插拔存储接口，保留同一套 `SessionHandle` 与代际迁移语义，底层按需切换至对象存储（S3/OSS）+ 元数据数据库（Postgres/SQLite）。
- **分布式单写租约与状态同步**：在多实例部署时，把进程内 `activeWriters` 替换为基于 Redis/etcd 或数据库租约表的分布式锁，并搭配单调递增的 fencing token（令牌号，用于拒绝旧持锁者的过期写入）防止“脑裂写入”（两个实例同时以为自己是唯一主节点）。
- **全链路可观测性与回放调试**：结合 `dsh_session_log` 上报的连续事件后缀与 `assistant/attempt` 黑匣子日志，搭建线上轨迹回放器——当某个用户反馈“第 14 步回答异常”时，工程师可以一键拉取对应代际快照与 `replayState`，在隔离环境里百分百复现当时的每一次决策。

当内核本身已经足够稳健，下一步就是让它真正“伸手”去操作开发者的本地机器。请继续进入[阶段 10.1：子进程 Seam 与 OS 级进程沙箱](/stages/stage-10/01-subprocess-seam-and-os-sandbox)，为 Agent 装上受控的子进程边界、OS 沙箱、持久终端、LSP 语义诊断与 Git Worktree 隔离工作区。

---

<!-- BEGIN FULL-SOURCE:stage9-capstone-all -->

## 完整项目源码清单（零省略，按顺序逐文件创建即可 100% 复现）

> 下面附带 **`DSH Production Kernel`** 的全部 **8 个完整源文件**，没有任何省略。

#### 文件 1/8：config-loader.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/config-loader.ts`

```ts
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
```

#### 文件 2/8：production-persistence.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/production-persistence.ts`

```ts
/**
 * 阶段 9 核心模块 2：生产级压缩代际会话持久化与 `SessionHandle` 单写锁
 *
 * 对应 dsh 源码思想：
 * - packages/core/session/src/persistence.ts（代际文件、单写租约、撕裂尾恢复）
 * - packages/core/session/src/migration.ts（v0 -> v1 -> v2 相邻静态迁移链）
 * - packages/core/session/src/records.ts（developer/message、stream 记录、assistant/attempt）
 *
 * 核心不变量：
 * 1. 单写锁（Single-Writer Lease）：同一进程内同一个 `SessionId` 同时只能有一个活跃写句柄。
 * 2. 只读与已关闭守卫：对只读句柄调用 `append()` 抛出 `SessionReadOnlyError`；
 *    对已关闭句柄调用 `read/append/flush` 抛出 `SessionHandleClosedError`。
 * 3. 有界写后缓冲（Write-Behind Batch Window）：按固定窗口合并落盘；
 *    `flush()` 作为强屏障，若底层写入失败会显式抛出错误并保留失败批次供重试。
 * 4. 代际压缩文件（`node:zlib` gzip）：
 *    - v0: `session.jsonl.gz`
 *    - v1: `session.v1.jsonl.gz`
 *    - v2: `session.v2.jsonl.gz`
 * 5. 相邻静态迁移链 `v0 -> v1 -> v2`：
 *    - 只读打开：纯内存迁移，绝不写入磁盘；
 *    - 写入打开：在原文件旁边独占发布 `session.v2.jsonl.gz`，绝不重命名、覆盖或删除旧代际文件。
 * 6. 仅头部 `stat(id)` 与 `list()`：只读取压缩文件首行 header 并生成不透明 `SessionPersistenceRevision`，
 *    不解析正文事件。
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import type { ContentBlock, Message } from '../../stage-02-session-log/capstone/session-engine.ts'

// ===================== 1. 品牌类型（Branded Types） =====================

/** 品牌化的会话 ID，防止与普通字符串混用 */
export type SessionId = string & { readonly __brand: 'SessionId' }

/** 品牌化的持久化修订令牌，供缓存/乐观并发比对使用 */
export type SessionPersistenceRevision = string & { readonly __brand: 'SessionPersistenceRevision' }

/** 将普通字符串安全地构造为 `SessionId` */
export function asSessionId(id: string): SessionId {
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new Error(`非法 SessionId: "${id}"（仅允许字母、数字、点、下划线与连字符）`)
  }
  return id as SessionId
}

/** 生成新的不透明修订令牌 */
function makeRevision(seed: string): SessionPersistenceRevision {
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24) as SessionPersistenceRevision
}

// ===================== 2. 强类型错误体系 =====================

/** 同一会话已被其他写句柄持有时抛出 */
export class SessionAlreadyOwnedError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId) {
    super(`会话 "${sessionId}" 已被另一个写句柄持有（违反单写租约）`)
    this.name = 'SessionAlreadyOwnedError'
    this.sessionId = sessionId
  }
}

/** 对只读句柄尝试写入时抛出 */
export class SessionReadOnlyError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId) {
    super(`会话 "${sessionId}" 以只读模式打开，禁止调用 append()`)
    this.name = 'SessionReadOnlyError'
    this.sessionId = sessionId
  }
}

/** 对已关闭句柄执行读写或 flush 时抛出 */
export class SessionHandleClosedError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId) {
    super(`会话句柄 "${sessionId}" 已关闭，无法继续操作`)
    this.name = 'SessionHandleClosedError'
    this.sessionId = sessionId
  }
}

/** 遇到高于当前内核支持上限的代际格式版本时抛出 */
export class SessionFormatUnsupportedError extends Error {
  readonly formatVersion: number
  constructor(formatVersion: number) {
    super(`不支持的会话格式版本: v${formatVersion}（当前内核仅支持 v0/v1/v2）`)
    this.name = 'SessionFormatUnsupportedError'
    this.formatVersion = formatVersion
  }
}

/** 持久化文件头缺失或不可恢复损坏时抛出 */
export class SessionPersistenceCorruptionError extends Error {
  readonly sessionId: SessionId
  constructor(sessionId: SessionId, detail: string) {
    super(`会话 "${sessionId}" 持久化数据损坏: ${detail}`)
    this.name = 'SessionPersistenceCorruptionError'
    this.sessionId = sessionId
  }
}

// ===================== 3. 生产级事件记录与头部 =====================

/** 会话格式版本号：v0 -> v1 -> v2 */
export type SessionFormatVersion = 0 | 1 | 2

/** 持久化文件首行元数据头 */
export interface PersistedSessionHeader {
  readonly kind: 'session/header'
  readonly sessionId: SessionId
  readonly formatVersion: SessionFormatVersion
  readonly createdAt: string
  readonly parentSessionId?: SessionId
  readonly inheritedEventCount: number
  readonly title?: string
  readonly tags?: readonly string[]
  /** 仅供投影缓存使用的可选摘要元数据 */
  readonly projectionCache?: Record<string, { stateVersion: number; asOfSeq: number; value: unknown }>
}

/** 紧凑定时流式记录：记录模型流式吐字的分片与相对毫秒偏移 */
export interface AssistantStreamRecord {
  readonly offsetMs: number
  readonly kind: 'reasoning' | 'text' | 'tool-call-delta'
  readonly delta: string
}

/** 开发者系统变更事件：记录运行时工具增删 */
export interface DeveloperMessageData {
  readonly change: 'tool-addition' | 'tool-removal'
  readonly toolName: string
  readonly detail?: string
}

/** 生产级 assistant 消息记录，可携带紧凑定时流记录 */
export interface ProductionAssistantMessageData {
  readonly content: readonly ContentBlock[]
  readonly provider?: string
  readonly model?: string
  readonly stream?: readonly AssistantStreamRecord[]
}

/** 仅日志记录的失败/重试尝试（绝不进入 `deriveMessages()`） */
export interface AssistantAttemptData {
  readonly attemptIndex: number
  readonly provider: string
  readonly model: string
  readonly errorMessage: string
  readonly durationMs: number
}

/** 投递水位线事件数据（供模块 4 两阶段事务使用） */
export interface DeliveryAcceptedData {
  readonly target: 'deepseek-session-log'
  readonly sessionId: SessionId
  readonly acceptedThroughSeq: number
  readonly acceptedAt: string
}

/** 生产级事件类型映射表 */
export interface ProductionEventMap {
  'user/message': { readonly text: string }
  'developer/message': DeveloperMessageData
  'assistant/message': ProductionAssistantMessageData
  'assistant/attempt': AssistantAttemptData
  'session-log-deepseek/delivery-accepted': DeliveryAcceptedData
}

export type ProductionEventType = keyof ProductionEventMap

/** 统一持久化事件封装 */
export interface ProductionSessionEvent<T extends ProductionEventType = ProductionEventType> {
  readonly seq: number
  readonly type: T
  readonly ts: string
  readonly data: ProductionEventMap[T]
}

/** 构造可送入 LLM 的消息投影：显式排除 `assistant/attempt` 与水位线事件 */
export function deriveMessagesFromProductionEvents(events: readonly ProductionSessionEvent[]): Message[] {
  const messages: Message[] = []
  for (const ev of events) {
    if (ev.type === 'user/message') {
      const data = ev.data as ProductionEventMap['user/message']
      messages.push({
        role: 'user',
        id: `u-${ev.seq}`,
        source: 'user',
        content: [{ type: 'text', text: data.text }],
      })
    } else if (ev.type === 'developer/message') {
      const data = ev.data as DeveloperMessageData
      const verb = data.change === 'tool-addition' ? '新增工具' : '移除工具'
      messages.push({
        role: 'user',
        id: `dev-${ev.seq}`,
        source: 'context',
        content: [{ type: 'text', text: `[developer] ${verb}: ${data.toolName}` }],
      })
    } else if (ev.type === 'assistant/message') {
      const data = ev.data as ProductionAssistantMessageData
      messages.push({
        role: 'assistant',
        content: data.content,
        provider: data.provider,
        model: data.model,
      })
    }
    // `assistant/attempt` 与 `session-log-deepseek/delivery-accepted` 均为 log-only，跳过！
  }
  return messages
}

// ===================== 4. 代际文件名与静态相邻迁移链 =====================

/** 根据格式版本返回规范的 gzip 文件名 */
export function generationFileName(version: SessionFormatVersion): string {
  if (version === 0) return 'session.jsonl.gz'
  if (version === 1) return 'session.v1.jsonl.gz'
  return 'session.v2.jsonl.gz'
}

/** 将 v0 原始记录迁移到 v1（补齐 `ts` 与标准字段） */
function migrateV0ToV1(
  header: PersistedSessionHeader,
  events: readonly Record<string, unknown>[],
): { header: PersistedSessionHeader; events: Record<string, unknown>[] } {
  const nextHeader: PersistedSessionHeader = {
    ...header,
    formatVersion: 1,
    inheritedEventCount: header.inheritedEventCount ?? 0,
  }
  const nextEvents = events.map((raw, idx) => ({
    seq: typeof raw['seq'] === 'number' ? raw['seq'] : idx + 1,
    type: raw['type'] === 'msg' ? 'user/message' : (raw['type'] ?? 'user/message'),
    ts: typeof raw['ts'] === 'string' ? raw['ts'] : header.createdAt,
    data:
      raw['type'] === 'msg'
        ? { text: String(raw['text'] ?? '') }
        : (raw['data'] ?? {}),
  }))
  return { header: nextHeader, events: nextEvents }
}

/** 将 v1 记录迁移到 v2（确保 `assistant/message` 可携带紧凑 `stream` 字段与规范头） */
function migrateV1ToV2(
  header: PersistedSessionHeader,
  events: readonly Record<string, unknown>[],
): { header: PersistedSessionHeader; events: Record<string, unknown>[] } {
  const nextHeader: PersistedSessionHeader = {
    ...header,
    formatVersion: 2,
    tags: header.tags ?? [],
  }
  const nextEvents = events.map((raw) => {
    if (raw['type'] === 'assistant/message') {
      const data = (raw['data'] ?? {}) as Record<string, unknown>
      return {
        ...raw,
        data: {
          ...data,
          stream: Array.isArray(data['stream']) ? data['stream'] : [],
        },
      }
    }
    return raw
  })
  return { header: nextHeader, events: nextEvents }
}

/**
 * 静态相邻迁移链：`v0 -> v1 -> v2`。
 * 每一步只关心相邻版本，杜绝 N×N 的跨版本转换矩阵。
 */
export function migrateSessionToV2(
  header: PersistedSessionHeader,
  rawEvents: readonly Record<string, unknown>[],
): { header: PersistedSessionHeader; events: ProductionSessionEvent[]; migratedFrom: SessionFormatVersion } {
  const migratedFrom = header.formatVersion
  if (migratedFrom > 2 || migratedFrom < 0) {
    throw new SessionFormatUnsupportedError(migratedFrom)
  }
  let curHeader = header
  let curEvents = [...rawEvents]
  if (curHeader.formatVersion === 0) {
    const step = migrateV0ToV1(curHeader, curEvents)
    curHeader = step.header
    curEvents = step.events
  }
  if (curHeader.formatVersion === 1) {
    const step = migrateV1ToV2(curHeader, curEvents)
    curHeader = step.header
    curEvents = step.events
  }
  return {
    header: curHeader,
    events: curEvents as unknown as ProductionSessionEvent[],
    migratedFrom,
  }
}

// ===================== 5. 句柄与统计接口 =====================

export type SessionAccessMode = 'read' | 'write'

/** 仅头部统计信息（不加载正文事件） */
export interface SessionStat {
  readonly id: SessionId
  readonly revision: SessionPersistenceRevision
  readonly header: PersistedSessionHeader
  readonly filePath: string
  readonly generationVersion: SessionFormatVersion
  readonly sizeBytes: number
  readonly mtimeMs: number
}

/** 生产级会话句柄（支持 `await using` 显式释放） */
export interface SessionHandle extends AsyncDisposable {
  readonly id: SessionId
  readonly header: PersistedSessionHeader
  readonly inheritedEventCount: number
  readonly access: SessionAccessMode
  read(offset?: number, length?: number): Promise<ProductionSessionEvent[]>
  append(
    events: readonly Omit<ProductionSessionEvent, 'seq' | 'ts'>[],
  ): Promise<ProductionSessionEvent[]>
  flush(): Promise<void>
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

export interface ProductionSessionStoreOptions {
  /** 根目录，每个会话占用一个子目录 `<baseDir>/<sessionId>/` */
  baseDir: string
  /** 有界写后批处理窗口（毫秒），默认 25ms */
  batchWindowMs?: number
  /** 可选钩子：在落盘前注入故障，供测试验证 flush 重试不丢数据 */
  beforeDiskWrite?: (sessionId: SessionId, filePath: string) => void
}

/** 安全解压 gzip 文件；若遇到截断/撕裂尾部，尽量保留已解压的有效前缀 */
function decompressWithTornTailRecovery(buffer: Buffer): { text: string; recoveredTornTail: boolean } {
  try {
    return { text: zlib.gunzipSync(buffer).toString('utf8'), recoveredTornTail: false }
  } catch {
    // 教学安全恢复：通过 Z_SYNC_FLUSH 分段解压，尽量抢救完整前缀字节
    try {
      const partial = zlib.gunzipSync(buffer, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
      return { text: partial.toString('utf8'), recoveredTornTail: true }
    } catch {
      return { text: '', recoveredTornTail: true }
    }
  }
}

/** 按换行解析 JSONL，丢弃不完整的尾部残片，保留连续有效前缀 */
function parseJsonlSafe(text: string): {
  header: PersistedSessionHeader | null
  events: Record<string, unknown>[]
  droppedTail: boolean
} {
  const lines = text.split('\n')
  let header: PersistedSessionHeader | null = null
  const events: Record<string, unknown>[] = []
  let droppedTail = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (i === 0 && parsed['kind'] === 'session/header') {
        header = parsed as unknown as PersistedSessionHeader
      } else {
        events.push(parsed)
      }
    } catch {
      // 仅保留连续有效前缀：遇到首个损坏行即停止并标记撕裂尾
      droppedTail = true
      break
    }
  }

  return { header, events, droppedTail }
}

/**
 * 生产级压缩代际会话存储引擎。
 */
export class ProductionSessionStore {
  private readonly baseDir: string
  private readonly batchWindowMs: number
  private readonly beforeDiskWrite?: (sessionId: SessionId, filePath: string) => void
  /** 进程内单写租约表：key 为 SessionId */
  private readonly activeWriters = new Set<SessionId>()

  constructor(options: ProductionSessionStoreOptions) {
    this.baseDir = path.resolve(options.baseDir)
    this.batchWindowMs = options.batchWindowMs ?? 25
    this.beforeDiskWrite = options.beforeDiskWrite
    fs.mkdirSync(this.baseDir, { recursive: true })
  }

  /** 会话目录路径 */
  sessionDir(id: SessionId): string {
    return path.join(this.baseDir, id)
  }

  /** 列出目录下现存的所有代际文件（按版本从高到低排序） */
  inspectGenerations(id: SessionId): { version: SessionFormatVersion; filePath: string; sizeBytes: number }[] {
    const dir = this.sessionDir(id)
    if (!fs.existsSync(dir)) return []
    const versions: SessionFormatVersion[] = [2, 1, 0]
    const out: { version: SessionFormatVersion; filePath: string; sizeBytes: number }[] = []
    for (const v of versions) {
      const p = path.join(dir, generationFileName(v))
      if (fs.existsSync(p)) {
        out.push({ version: v, filePath: p, sizeBytes: fs.statSync(p).size })
      }
    }
    return out
  }

  /** 查找最高版本的代际文件 */
  private findLatestGeneration(id: SessionId): { version: SessionFormatVersion; filePath: string } | null {
    const list = this.inspectGenerations(id)
    const first = list[0]
    return first ? { version: first.version, filePath: first.filePath } : null
  }

  /** 写入完整 gzip 代际文件（使用 `.tmp` + 原子写保护新文件） */
  private writeGenerationFile(
    sessionId: SessionId,
    filePath: string,
    header: PersistedSessionHeader,
    events: readonly ProductionSessionEvent[],
  ): void {
    this.beforeDiskWrite?.(sessionId, filePath)
    const lines = [JSON.stringify(header), ...events.map((e) => JSON.stringify(e))]
    const payload = lines.join('\n') + '\n'
    const compressed = zlib.gzipSync(Buffer.from(payload, 'utf8'))
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpPath, compressed)
    fs.renameSync(tmpPath, filePath)
  }

  /**
   * 仅读取首行头部创建 `stat(id)`，不反序列化正文事件。
   */
  stat(id: SessionId): SessionStat | null {
    const latest = this.findLatestGeneration(id)
    if (!latest) return null
    const st = fs.statSync(latest.filePath)
    const raw = fs.readFileSync(latest.filePath)
    const { text } = decompressWithTornTailRecovery(raw)
    const firstNewline = text.indexOf('\n')
    const headerLine = (firstNewline === -1 ? text : text.slice(0, firstNewline)).trim()
    if (!headerLine) {
      throw new SessionPersistenceCorruptionError(id, '文件缺少首行 header')
    }
    let header: PersistedSessionHeader
    try {
      header = JSON.parse(headerLine) as PersistedSessionHeader
    } catch {
      throw new SessionPersistenceCorruptionError(id, '首行 header 不是合法 JSON')
    }
    if (header.formatVersion > 2 || header.formatVersion < 0) {
      throw new SessionFormatUnsupportedError(header.formatVersion)
    }
    const revision = makeRevision(`${id}:${latest.version}:${st.size}:${st.mtimeMs}`)
    return {
      id,
      revision,
      header,
      filePath: latest.filePath,
      generationVersion: latest.version,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
    }
  }

  /** 枚举所有会话的头部统计（不加载正文事件） */
  list(): SessionStat[] {
    if (!fs.existsSync(this.baseDir)) return []
    const entries = fs.readdirSync(this.baseDir, { withFileTypes: true })
    const results: SessionStat[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        const id = asSessionId(entry.name)
        const st = this.stat(id)
        if (st) results.push(st)
      } catch {
        // 忽略非会话目录或损坏条目，避免单个坏目录阻塞全量列表
      }
    }
    return results.sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * 写入一份历史代际文件（主要用于教学示例与迁移测试）。
   */
  seedLegacyGeneration(
    id: SessionId,
    version: SessionFormatVersion,
    header: Omit<PersistedSessionHeader, 'kind' | 'sessionId' | 'formatVersion'>,
    rawEvents: readonly Record<string, unknown>[],
  ): string {
    const fullHeader: PersistedSessionHeader = {
      kind: 'session/header',
      sessionId: id,
      formatVersion: version,
      ...header,
    }
    const filePath = path.join(this.sessionDir(id), generationFileName(version))
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const lines = [JSON.stringify(fullHeader), ...rawEvents.map((e) => JSON.stringify(e))]
    const gz = zlib.gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))
    fs.writeFileSync(filePath, gz)
    return filePath
  }

  /**
   * 打开一个会话句柄（只读或独占写）。
   *
   * 关键规则：
   * - `access === 'write'` 会抢占进程内单写租约；冲突时立即抛 `SessionAlreadyOwnedError`；
   * - 读取旧代际文件时，只读打开只在内存中执行 `v0 -> v1 -> v2` 迁移，**不写盘**；
   * - 写入打开旧代际文件时，独占发布 `session.v2.jsonl.gz` 在原文件旁边，**绝不修改/删除/重命名旧文件**。
   */
  async open(
    id: SessionId,
    options: {
      access: SessionAccessMode
      createIfMissing?: boolean
      title?: string
      parentSessionId?: SessionId
      inheritedEventCount?: number
      projectionCache?: PersistedSessionHeader['projectionCache']
    },
  ): Promise<SessionHandle> {
    if (options.access === 'write') {
      if (this.activeWriters.has(id)) {
        throw new SessionAlreadyOwnedError(id)
      }
      this.activeWriters.add(id)
    }

    try {
      const latest = this.findLatestGeneration(id)
      let header: PersistedSessionHeader
      let events: ProductionSessionEvent[]
      let migratedFrom: SessionFormatVersion = 2

      if (!latest) {
        if (!options.createIfMissing) {
          throw new SessionPersistenceCorruptionError(id, '会话不存在且未指定 createIfMissing')
        }
        header = {
          kind: 'session/header',
          sessionId: id,
          formatVersion: 2,
          createdAt: new Date().toISOString(),
          parentSessionId: options.parentSessionId,
          inheritedEventCount: options.inheritedEventCount ?? 0,
          title: options.title,
          tags: [],
          projectionCache: options.projectionCache,
        }
        events = []
        if (options.access === 'write') {
          const v2Path = path.join(this.sessionDir(id), generationFileName(2))
          this.writeGenerationFile(id, v2Path, header, events)
        }
      } else {
        const rawBuf = fs.readFileSync(latest.filePath)
        const { text } = decompressWithTornTailRecovery(rawBuf)
        const parsed = parseJsonlSafe(text)
        if (!parsed.header) {
          throw new SessionPersistenceCorruptionError(id, '无法解析会话首行 header')
        }
        if (parsed.header.formatVersion > 2 || parsed.header.formatVersion < 0) {
          throw new SessionFormatUnsupportedError(parsed.header.formatVersion)
        }
        const migrated = migrateSessionToV2(parsed.header, parsed.events)
        header = migrated.header
        events = migrated.events
        migratedFrom = migrated.migratedFrom

        // 写模式遇到旧代际文件：在原文件旁边新建 session.v2.jsonl.gz，绝不动源文件！
        if (options.access === 'write' && migratedFrom < 2) {
          const v2Path = path.join(this.sessionDir(id), generationFileName(2))
          if (!fs.existsSync(v2Path)) {
            this.writeGenerationFile(id, v2Path, header, events)
          }
        }
      }

      const v2Path = path.join(this.sessionDir(id), generationFileName(2))
      let closed = false
      let dirty = false
      let timer: NodeJS.Timeout | null = null
      let lastSeq = events.length > 0 ? events[events.length - 1]!.seq : 0
      const pendingBuffer: ProductionSessionEvent[] = []
      const store = this

      const ensureOpen = () => {
        if (closed) throw new SessionHandleClosedError(id)
      }

      const clearTimer = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }

      /** 刷新有界批处理缓冲；若失败则保留 `dirty = true` 与 `pendingBuffer` 并显式抛错 */
      const flushImpl = async (): Promise<void> => {
        ensureOpen()
        if (options.access === 'read') return
        clearTimer()
        if (!dirty && pendingBuffer.length === 0) return

        const snapshot = [...events, ...pendingBuffer]
        try {
          store.writeGenerationFile(id, v2Path, header, snapshot)
          events.push(...pendingBuffer)
          pendingBuffer.length = 0
          dirty = false
        } catch (err) {
          // 保留失败批次，等待下次 flush 重试，并响亮抛出错误
          dirty = true
          throw err
        }
      }

      const scheduleFlush = () => {
        if (timer) return
        timer = setTimeout(() => {
          timer = null
          void flushImpl().catch(() => {
            // 后台窗口定时刷盘失败时保留 dirty，等待调用方显式 flush() 捕获
          })
        }, store.batchWindowMs)
      }

      const closeImpl = async (): Promise<void> => {
        if (closed) return
        try {
          if (options.access === 'write' && (dirty || pendingBuffer.length > 0)) {
            await flushImpl()
          }
        } finally {
          clearTimer()
          closed = true
          if (options.access === 'write') {
            store.activeWriters.delete(id)
          }
        }
      }

      return {
        id,
        header,
        inheritedEventCount: header.inheritedEventCount,
        access: options.access,
        async read(offset = 0, length?: number): Promise<ProductionSessionEvent[]> {
          ensureOpen()
          const all = pendingBuffer.length > 0 ? [...events, ...pendingBuffer] : [...events]
          const start = Math.max(0, offset)
          if (length === undefined) return all.slice(start)
          return all.slice(start, start + Math.max(0, length))
        },
        async append(
          incoming: readonly Omit<ProductionSessionEvent, 'seq' | 'ts'>[],
        ): Promise<ProductionSessionEvent[]> {
          ensureOpen()
          if (options.access !== 'write') {
            throw new SessionReadOnlyError(id)
          }
          const created: ProductionSessionEvent[] = []
          for (const item of incoming) {
            lastSeq += 1
            const ev: ProductionSessionEvent = {
              seq: lastSeq,
              type: item.type,
              ts: new Date().toISOString(),
              data: item.data,
            }
            pendingBuffer.push(ev)
            created.push(ev)
          }
          if (created.length > 0) {
            dirty = true
            scheduleFlush()
          }
          return created
        },
        flush: flushImpl,
        close: closeImpl,
        [Symbol.asyncDispose]: closeImpl,
      }
    } catch (err) {
      if (options.access === 'write') {
        this.activeWriters.delete(id)
      }
      throw err
    }
  }
}
```

#### 文件 3/8：session-projections.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/session-projections.ts`

```ts
/**
 * 阶段 9 核心模块 3：`ctx.sessionProjections` 同步折叠与缓存注册中心
 *
 * 对应 dsh 源码思想：
 * - packages/core/session/src/projections.ts（同步状态折叠、引用一致性门控、错误隔离）
 * - packages/core/session/src/projection-cache.ts（基于 header 的快速缓存命中判定）
 *
 * 核心教学目标：
 * 1. 定义声明式 `ProjectionDefinition<K, S>`，将事件流纯函数折叠为可订阅视图。
 * 2. 严格执行 `Object.is` 引用相等检查：若 `apply()` 返回同一引用，绝不向下游广播变更。
 * 3. 故障隔离：单个投影单元在某个事件抛出异常时，状态冻结在异常前的 `seq`，
 *    并在 `meta[key].error = true` 上标红，不影响其他投影单元继续前进。
 * 4. `dispose()` 注销后，已发放的 `readerFor()` 读取器仍可安全读取最后一份快照，避免 UI 悬空崩溃。
 * 5. `summaryKeys()` 自动剔除 `wire.summary === false` 的投影键，减小列表接口载荷。
 * 6. `SessionProjectionCache.getProjectionsFromCache()` 返回显式 `hit | unknown` 状态，
 *    支持 `acceptLowerFormatVersion` 版本兼容开关。
 */

import type { PersistedSessionHeader, ProductionSessionEvent } from './production-persistence.ts'

// ===================== 1. 投影定义与句柄类型 =====================

/** 投影在线路协议层的可选元数据 */
export interface ProjectionWireOptions {
  /** 对应对外暴露的视图名 */
  readonly view: string
  /** 是否允许进入列表摘要载荷；设为 false 时会被 `summaryKeys()` 排除 */
  readonly summary?: boolean
}

/** 单个投影单元的声明式定义 */
export interface ProjectionDefinition<K extends string = string, S = unknown> {
  readonly key: K
  readonly stateVersion: number
  /** 根据会话头与继承事件数构造初始状态 */
  init(header: PersistedSessionHeader, inheritedEventCount: number): S
  /** 同步纯函数折叠单条事件；若无变化应返回原 `state` 引用以触发 `Object.is` 去重 */
  apply(state: S, event: ProductionSessionEvent): S
  readonly wire?: ProjectionWireOptions
}

/** 单个投影的运行时元信息 */
export interface ProjectionMeta {
  readonly stateVersion: number
  readonly asOfSeq: number
  readonly error?: boolean
  readonly errorMessage?: string
}

/** `getProjections()` 返回的统一快照 */
export interface ProjectionSnapshot {
  readonly asOfSeq: number
  readonly values: Record<string, unknown>
  readonly meta: Record<string, ProjectionMeta>
  readonly error?: string
}

/** 投影目标会话的最小只读接口 */
export interface ProjectableSession {
  readonly header: PersistedSessionHeader
  readonly inheritedEventCount: number
  readonly events: readonly ProductionSessionEvent[]
}

/** 可读取的会话投影读取器（在注销后仍可安全读取最后快照） */
export interface ProjectionReader<S> {
  read(): S | undefined
  readonly key: string
}

/** 注册后返回给插件的句柄 */
export interface ProjectionHandle<S> {
  readonly key: string
  stateOf(session: ProjectableSession): S
  readerFor(session: ProjectableSession): ProjectionReader<S>
  dispose(): void
}

/** 投影变更监听回调 */
export type ProjectionChangeListener = (key: string, sessionId: string, asOfSeq: number, value: unknown) => void

interface RegisteredEntry {
  def: ProjectionDefinition<string, unknown>
  disposed: boolean
}

interface CachedCell {
  state: unknown
  asOfSeq: number
  error: boolean
  errorMessage?: string
  /** 用于在 `dispose()` 后继续向已有 reader 返回最后状态 */
  lastKnown: unknown
}

// ===================== 2. 同步投影注册中心 =====================

/**
 * `ctx.sessionProjections` 同步折叠注册中心。
 */
export class SessionProjectionRegistry {
  private readonly entries = new Map<string, RegisteredEntry>()
  /** 按 `sessionId -> key -> CachedCell` 维护增量折叠状态 */
  private readonly cells = new Map<string, Map<string, CachedCell>>()
  private readonly listeners = new Set<ProjectionChangeListener>()

  /** 订阅状态真正发生变化（`!Object.is(prev, next)`）的通知 */
  onChange(listener: ProjectionChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 注册一个投影单元，并返回包含 `stateOf` / `readerFor` / `dispose` 的句柄 */
  register<K extends string, S>(def: ProjectionDefinition<K, S>): ProjectionHandle<S> {
    if (this.entries.has(def.key)) {
      throw new Error(`投影键 "${def.key}" 已注册，禁止重复注册`)
    }
    const entry: RegisteredEntry = {
      def: def as unknown as ProjectionDefinition<string, unknown>,
      disposed: false,
    }
    this.entries.set(def.key, entry)

    const readerFor = (session: ProjectableSession): ProjectionReader<S> => {
      const sessionId = session.header.sessionId
      // 若注册仍活跃，先同步计算一次确保拿到最新值
      if (!entry.disposed) {
        this.evaluateSingle(entry.def, session)
      }
      return {
        key: def.key,
        read: () => {
          const cell = this.cells.get(sessionId)?.get(def.key)
          return (cell ? cell.lastKnown : undefined) as S | undefined
        },
      }
    }

    return {
      key: def.key,
      stateOf: (session: ProjectableSession): S => {
        const cell = this.evaluateSingle(entry.def, session)
        return cell.state as S
      },
      readerFor,
      dispose: () => {
        if (entry.disposed) return
        entry.disposed = true
        this.entries.delete(def.key)
        // 注意：有意保留 `this.cells` 中的 `lastKnown`，保证已有 reader 注销后仍可安全读取
      },
    }
  }

  /** 返回所有允许进入摘要列表载荷的投影键（排除 `wire.summary === false`） */
  summaryKeys(): string[] {
    const keys: string[] = []
    for (const [key, entry] of this.entries.entries()) {
      if (entry.def.wire?.summary === false) continue
      keys.push(key)
    }
    return keys
  }

  /** 批量获取会话投影快照；单单元异常不会阻塞其他投影 */
  getProjections(session: ProjectableSession, keys?: readonly string[]): ProjectionSnapshot {
    const targetKeys = keys ?? Array.from(this.entries.keys())
    const values: Record<string, unknown> = {}
    const meta: Record<string, ProjectionMeta> = {}
    let minAsOf = session.events.length > 0 ? session.events[session.events.length - 1]!.seq : 0
    const errors: string[] = []

    for (const key of targetKeys) {
      const entry = this.entries.get(key)
      if (!entry) continue
      const cell = this.evaluateSingle(entry.def, session)
      values[key] = cell.state
      meta[key] = {
        stateVersion: entry.def.stateVersion,
        asOfSeq: cell.asOfSeq,
        ...(cell.error ? { error: true, errorMessage: cell.errorMessage } : {}),
      }
      if (cell.asOfSeq < minAsOf) {
        minAsOf = cell.asOfSeq
      }
      if (cell.error) {
        errors.push(`${key}: ${cell.errorMessage ?? 'unknown error'}`)
      }
    }

    return {
      asOfSeq: minAsOf,
      values,
      meta,
      ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    }
  }

  private getSessionCells(sessionId: string): Map<string, CachedCell> {
    let map = this.cells.get(sessionId)
    if (!map) {
      map = new Map()
      this.cells.set(sessionId, map)
    }
    return map
  }

  private evaluateSingle(def: ProjectionDefinition<string, unknown>, session: ProjectableSession): CachedCell {
    const sessionId = session.header.sessionId
    const sessionCells = this.getSessionCells(sessionId)
    let cell = sessionCells.get(def.key)

    if (!cell) {
      const initial = def.init(session.header, session.inheritedEventCount)
      cell = {
        state: initial,
        asOfSeq: 0,
        error: false,
        lastKnown: initial,
      }
      sessionCells.set(def.key, cell)
    }

    // 已经处于错误隔离态时，保持在出错前的 seq 不再继续前进
    if (cell.error) {
      return cell
    }

    for (const event of session.events) {
      if (event.seq <= cell.asOfSeq) continue
      try {
        const prev = cell.state
        const next = def.apply(prev, event)
        cell.asOfSeq = event.seq
        // 严格使用 Object.is 判断引用是否变化；未变化时绝不触发下游通知
        if (!Object.is(prev, next)) {
          cell.state = next
          cell.lastKnown = next
          for (const listener of this.listeners) {
            listener(def.key, sessionId, cell.asOfSeq, next)
          }
        }
      } catch (err) {
        cell.error = true
        cell.errorMessage = err instanceof Error ? err.message : String(err)
        break
      }
    }

    return cell
  }
}

// ===================== 3. 头部投影缓存判定器 =====================

/** 缓存查询选项 */
export interface ProjectionCacheQueryOptions {
  /** 是否允许命中低于当前注册版本号的历史格式缓存 */
  acceptLowerFormatVersion?: boolean
}

/** 显式缓存查询结果（绝不用 `null` 模糊表达未命中） */
export type ProjectionCacheLookupResult =
  | {
      readonly status: 'hit'
      readonly values: Record<string, unknown>
      readonly meta: Record<string, ProjectionMeta>
    }
  | {
      readonly status: 'unknown'
      readonly reason: string
    }

/**
 * 基于会话头部 `header.projectionCache` 的轻量缓存读取器。
 * 无需解压并重放正文事件，即可判定列表页所需的投影摘要是否命中。
 */
export class SessionProjectionCache {
  private readonly registry: SessionProjectionRegistry

  constructor(registry: SessionProjectionRegistry) {
    this.registry = registry
  }

  /**
   * 尝试直接从 `header` 读取投影缓存。
   */
  getProjectionsFromCache(
    header: PersistedSessionHeader,
    keys?: readonly string[],
    options: ProjectionCacheQueryOptions = {},
  ): ProjectionCacheLookupResult {
    const cache = header.projectionCache
    if (!cache) {
      return { status: 'unknown', reason: '会话头未携带 projectionCache' }
    }

    const targetKeys = keys ?? this.registry.summaryKeys()
    if (targetKeys.length === 0) {
      return { status: 'unknown', reason: '没有可查询的目标投影键' }
    }

    const values: Record<string, unknown> = {}
    const meta: Record<string, ProjectionMeta> = {}

    for (const key of targetKeys) {
      const entry = cache[key]
      if (!entry) {
        return { status: 'unknown', reason: `缓存缺少投影键 "${key}"` }
      }
      if (!options.acceptLowerFormatVersion && entry.stateVersion < 1) {
        return { status: 'unknown', reason: `投影键 "${key}" 版本过低 (v${entry.stateVersion})` }
      }
      if (header.formatVersion < 2 && !options.acceptLowerFormatVersion) {
        return {
          status: 'unknown',
          reason: `会话格式版本 v${header.formatVersion} 低于要求且未开启 acceptLowerFormatVersion`,
        }
      }
      values[key] = entry.value
      meta[key] = {
        stateVersion: entry.stateVersion,
        asOfSeq: entry.asOfSeq,
      }
    }

    return { status: 'hit', values, meta }
  }
}
```

#### 文件 4/8：wire-extensions.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/wire-extensions.ts`

```ts
/**
 * 阶段 9 核心模块 4：DeepSeek LLM API 线协议扩展与两阶段水位线事务
 *
 * 对应 dsh 源码思想：
 * - packages/providers/deepseek/src/wire-extensions.ts
 * - packages/providers/deepseek/src/session-log-extension.ts
 * - packages/providers/deepseek/src/replay-state.ts
 *
 * 核心教学目标：
 * 1. `DeepSeekLlmApiExtensionRegistry`：
 *    - 强制插件自定义头匹配 `/^x-deepseek-harness-[a-z0-9-]+$/`；
 *    - 禁止插件覆写保留头（`user-id` / `session-id` / `compact`）；
 *    - 强制顶层扩展 body 字段以 `dsh_` 开头、唯一且不与基础请求字段冲突。
 * 2. 标准请求头构建器 `buildDeepSeekHarnessHeaders()`：
 *    输出 `user-agent`（`deepseek-harness/<ver> dsh-profile/<encoded>`）以及完整的追踪头。
 * 3. `PluginPackageInventoryContributor` (`dsh_plugin_packages`)：
 *    按 `(name, version?)` 去重并执行与区域设置无关的确定性排序（缺失 version 排在最前）。
 * 4. `SessionLogExtensionContributor` (`dsh_session_log`)：
 *    - 不可变 `session` 头部投影与 `environment` 宿主事实；
 *    - UTF-8 `maxBytes` 连续尾部切片（确保不劈开多字节字符且不丢尾事件）；
 *    - 两阶段事务：`prepare -> HTTP 2xx -> accept()` 追加 `session-log-deepseek/delivery-accepted` 水位线；
 *    - 分叉会话忽略外部 `sessionId` 的旧水位线；非 2xx 响应绝不推进水位线。
 * 5. `ReplayStateGuard`：
 *    确保 `AssistantProviderMetadata.replayState` 严格归属于创建它的单个适配器，跨 provider 自动剥离。
 */

import * as os from 'node:os'
import type {
  DeliveryAcceptedData,
  PersistedSessionHeader,
  ProductionSessionEvent,
  SessionId,
} from './production-persistence.ts'

// ===================== 1. 线协议扩展注册中心 =====================

/** 允许插件声明的自定义请求头正则 */
export const PLUGIN_HEADER_REGEX = /^x-deepseek-harness-[a-z0-9-]+$/

/** 系统保留头（禁止插件注册或覆写） */
export const RESERVED_PLUGIN_HEADERS = new Set([
  'x-deepseek-harness-user-id',
  'x-deepseek-harness-session-id',
  'x-deepseek-harness-compact',
])

/** 禁止插件 `dsh_*` 覆盖的基础请求体字段 */
export const BASE_REQUEST_BODY_FIELDS = new Set([
  'model',
  'messages',
  'stream',
  'temperature',
  'max_tokens',
  'tools',
  'tool_choice',
])

/** 线协议插件扩展声明 */
export interface WireExtensionRegistration {
  /** 扩展名 */
  readonly name: string
  /** 插件要附加的额外 HTTP 头 */
  readonly headers?: Record<string, string>
  /** 插件要附加的顶层 `dsh_*` 请求体字段名列表 */
  readonly bodyFields?: readonly string[]
  /** 每次构造请求时生成对应 `dsh_*` 字段的值 */
  contributeBody?: () => Record<string, unknown>
}

/**
 * DeepSeek LLM API 线协议扩展注册中心。
 */
export class DeepSeekLlmApiExtensionRegistry {
  private readonly registrations = new Map<string, WireExtensionRegistration>()
  private readonly claimedBodyFields = new Map<string, string>()

  /** 注册一个线协议扩展，并在注册瞬间执行完整命名空间与冲突校验 */
  register(reg: WireExtensionRegistration): () => void {
    if (this.registrations.has(reg.name)) {
      throw new Error(`线协议扩展 "${reg.name}" 已存在`)
    }

    // 1. 校验请求头命名空间与保留字
    for (const rawKey of Object.keys(reg.headers ?? {})) {
      const key = rawKey.toLowerCase()
      if (!PLUGIN_HEADER_REGEX.test(key)) {
        throw new Error(`非法扩展头 "${rawKey}"：必须匹配 ${PLUGIN_HEADER_REGEX}`)
      }
      if (RESERVED_PLUGIN_HEADERS.has(key)) {
        throw new Error(`禁止覆盖保留请求头 "${rawKey}"`)
      }
    }

    // 2. 校验顶层 body 字段必须以 `dsh_` 开头、不冲突且不覆盖基础字段
    for (const field of reg.bodyFields ?? []) {
      if (BASE_REQUEST_BODY_FIELDS.has(field)) {
        throw new Error(`扩展字段 "${field}" 与基础请求字段冲突`)
      }
      if (!field.startsWith('dsh_')) {
        throw new Error(`扩展字段 "${field}" 必须以 "dsh_" 前缀开头`)
      }
      const owner = this.claimedBodyFields.get(field)
      if (owner) {
        throw new Error(`扩展字段 "${field}" 已被插件 "${owner}" 占用`)
      }
    }

    this.registrations.set(reg.name, reg)
    for (const field of reg.bodyFields ?? []) {
      this.claimedBodyFields.set(field, reg.name)
    }

    return () => {
      this.registrations.delete(reg.name)
      for (const field of reg.bodyFields ?? []) {
        this.claimedBodyFields.delete(field)
      }
    }
  }

  /** 合并基础请求体与所有扩展贡献的 `dsh_*` 字段 */
  buildExtendedBody(baseBody: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...baseBody }
    for (const reg of this.registrations.values()) {
      const extra = reg.contributeBody?.() ?? {}
      for (const [k, v] of Object.entries(extra)) {
        if (BASE_REQUEST_BODY_FIELDS.has(k)) {
          throw new Error(`插件 "${reg.name}" 试图在运行时覆盖基础请求字段 "${k}"`)
        }
        if (!k.startsWith('dsh_')) {
          throw new Error(`插件 "${reg.name}" 运行时输出非法字段 "${k}"（必须以 dsh_ 开头）`)
        }
        out[k] = v
      }
    }
    return out
  }

  /** 收集所有插件允许附加的自定义头 */
  collectPluginHeaders(): Record<string, string> {
    const headers: Record<string, string> = {}
    for (const reg of this.registrations.values()) {
      for (const [k, v] of Object.entries(reg.headers ?? {})) {
        headers[k.toLowerCase()] = v
      }
    }
    return headers
  }
}

// ===================== 2. 标准请求头构建器 =====================

export interface HarnessHeaderInput {
  harnessVersion: string
  profile: string
  userId: string
  sessionId: SessionId
  compact?: boolean
  sessionType?: 'primary' | 'subagent'
  subagentParentSessionId?: SessionId
  pluginHeaders?: Record<string, string>
}

/**
 * 构建 DeepSeek Harness 标准线协议请求头。
 */
export function buildDeepSeekHarnessHeaders(input: HarnessHeaderInput): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': `deepseek-harness/${input.harnessVersion} dsh-profile/${encodeURIComponent(input.profile)}`,
    'x-deepseek-harness-user-id': input.userId,
    'x-deepseek-harness-session-id': input.sessionId,
    'x-deepseek-harness-compact': String(Boolean(input.compact)),
    'x-deepseek-harness-session-type': input.sessionType ?? 'primary',
  }

  if (input.subagentParentSessionId) {
    headers['x-deepseek-harness-subagent-parent-session-id'] = input.subagentParentSessionId
  }

  for (const [k, v] of Object.entries(input.pluginHeaders ?? {})) {
    const lower = k.toLowerCase()
    if (!PLUGIN_HEADER_REGEX.test(lower) || RESERVED_PLUGIN_HEADERS.has(lower)) continue
    headers[lower] = v
  }

  return headers
}

// ===================== 3. dsh_plugin_packages 贡献器 =====================

export interface PluginPackageEntry {
  readonly name: string
  readonly version?: string
}

/** 区域设置无关的字符串比较（避免 localeCompare 导致不同机器排序不一致） */
function asciiCompare(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * 收集、去重并确定性排序当前已安装插件包清单。
 * - 按 `(name, version?)` 去重；
 * - 同名包缺失 `version` 时排在最前面。
 */
export class PluginPackageInventoryContributor {
  readonly fieldName = 'dsh_plugin_packages'

  contribute(entries: readonly PluginPackageEntry[]): { dsh_plugin_packages: PluginPackageEntry[] } {
    const seen = new Map<string, PluginPackageEntry>()
    for (const entry of entries) {
      const key = `${entry.name}\0${entry.version ?? ''}`
      if (!seen.has(key)) {
        seen.set(
          key,
          entry.version !== undefined ? { name: entry.name, version: entry.version } : { name: entry.name },
        )
      }
    }

    const sorted = Array.from(seen.values()).sort((a, b) => {
      const nameCmp = asciiCompare(a.name, b.name)
      if (nameCmp !== 0) return nameCmp
      if (a.version === undefined && b.version === undefined) return 0
      if (a.version === undefined) return -1
      if (b.version === undefined) return 1
      return asciiCompare(a.version, b.version)
    })

    return { dsh_plugin_packages: sorted }
  }
}

// ===================== 4. dsh_session_log 两阶段水位线事务 =====================

export interface SessionLogEnvironmentFacts {
  readonly platform: string
  readonly arch: string
  readonly nodeVersion: string
  readonly hostnameHash: string
}

export interface SessionLogWirePayload {
  readonly session: {
    readonly id: SessionId
    readonly formatVersion: number
    readonly createdAt: string
    readonly parentSessionId?: SessionId
    readonly inheritedEventCount: number
  }
  readonly environment: SessionLogEnvironmentFacts
  readonly fromSeq: number
  readonly throughSeq: number
  readonly events: ProductionSessionEvent[]
  readonly truncated: boolean
  readonly byteLength: number
}

export interface PreparedSessionLogDelivery {
  readonly payload: SessionLogWirePayload
  readonly targetSessionId: SessionId
  readonly throughSeq: number
  /**
   * 第二阶段确认：仅当 HTTP 状态码为 2xx 时才追加水位线事件并返回它；
   * 非 2xx 时返回 `null` 且绝不推进水位线。
   */
  accept(httpStatus: number): Omit<ProductionSessionEvent<'session-log-deepseek/delivery-accepted'>, 'seq' | 'ts'> | null
}

/**
 * `dsh_session_log` 线协议扩展贡献器：
 * - 从现有事件流中寻找归属于当前 `sessionId` 的最新投递水位线（忽略分叉父会话的外部水位线）；
 * - 按 UTF-8 `maxBytes` 从尾部向前选取连续事件后缀；
 * - 通过 `prepare() -> HTTP 2xx -> accept()` 两阶段语义保证不丢不乱序。
 */
export class SessionLogExtensionContributor {
  readonly fieldName = 'dsh_session_log'

  /** 计算当前会话已确认的最高水位线 seq（忽略外来 `sessionId` 的水位线事件） */
  getAcceptedWatermark(sessionId: SessionId, events: readonly ProductionSessionEvent[]): number {
    let maxSeq = 0
    for (const ev of events) {
      if (ev.type !== 'session-log-deepseek/delivery-accepted') continue
      const data = ev.data as DeliveryAcceptedData
      // 关键：分叉会话可能继承父会话的投递记录，必须忽略非本 sessionId 的水位线！
      if (data.sessionId !== sessionId) continue
      if (data.acceptedThroughSeq > maxSeq) {
        maxSeq = data.acceptedThroughSeq
      }
    }
    return maxSeq
  }

  /** 按 UTF-8 字节上限截取连续事件后缀（保证从末尾往前连续完整，不丢最新事件） */
  sliceSuffixByUtf8Bytes(
    events: readonly ProductionSessionEvent[],
    maxBytes: number,
  ): { events: ProductionSessionEvent[]; truncated: boolean; byteLength: number } {
    const selected: ProductionSessionEvent[] = []
    let used = 0
    let truncated = false

    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!
      const cost = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1
      if (used + cost > maxBytes) {
        truncated = true
        break
      }
      selected.push(ev)
      used += cost
    }

    selected.reverse()
    return { events: selected, truncated, byteLength: used }
  }

  /**
   * 两阶段投递第一阶段：`prepare`。
   * 返回可发送载荷以及仅在 HTTP 2xx 时生效的 `accept(httpStatus)` 提交函数。
   */
  prepare(
    header: PersistedSessionHeader,
    events: readonly ProductionSessionEvent[],
    options: { maxBytes?: number; environment?: SessionLogEnvironmentFacts } = {},
  ): PreparedSessionLogDelivery {
    const maxBytes = options.maxBytes ?? 64 * 1024
    const watermark = this.getAcceptedWatermark(header.sessionId, events)
    const unsent = events.filter(
      (ev) => ev.seq > watermark && ev.type !== 'session-log-deepseek/delivery-accepted',
    )
    const sliced = this.sliceSuffixByUtf8Bytes(unsent, maxBytes)
    const fromSeq = sliced.events.length > 0 ? sliced.events[0]!.seq : watermark
    const throughSeq = sliced.events.length > 0 ? sliced.events[sliced.events.length - 1]!.seq : watermark

    const envFacts: SessionLogEnvironmentFacts = options.environment ?? {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      hostnameHash: os.hostname().slice(0, 6) + '***',
    }

    const payload: SessionLogWirePayload = {
      session: {
        id: header.sessionId,
        formatVersion: header.formatVersion,
        createdAt: header.createdAt,
        parentSessionId: header.parentSessionId,
        inheritedEventCount: header.inheritedEventCount,
      },
      environment: envFacts,
      fromSeq,
      throughSeq,
      events: sliced.events,
      truncated: sliced.truncated,
      byteLength: sliced.byteLength,
    }

    return {
      payload,
      targetSessionId: header.sessionId,
      throughSeq,
      accept(httpStatus: number) {
        if (httpStatus < 200 || httpStatus >= 300 || sliced.events.length === 0) {
          return null
        }
        return {
          type: 'session-log-deepseek/delivery-accepted',
          data: {
            target: 'deepseek-session-log',
            sessionId: header.sessionId,
            acceptedThroughSeq: throughSeq,
            acceptedAt: new Date().toISOString(),
          },
        }
      },
    }
  }
}

// ===================== 5. replayState 跨适配器隔离守卫 =====================

/** 某条 assistant 消息附带的供应商私有元数据 */
export interface AssistantProviderMetadata {
  readonly adapterId: string
  readonly replayState?: unknown
}

/**
 * `replayState` 单适配器归属隔离守卫。
 *
 * 原因：不同模型供应商的 reasoning/signature 回放状态结构完全不兼容，
 * 切换 provider 时必须剥离异源 `replayState`，避免上游 API 报错。
 */
export class ReplayStateGuard {
  /** 仅当 `metadata.adapterId === targetAdapterId` 时才放行 `replayState` */
  sanitizeForAdapter(
    metadata: AssistantProviderMetadata | undefined,
    targetAdapterId: string,
  ): AssistantProviderMetadata | undefined {
    if (!metadata) return undefined
    if (metadata.adapterId === targetAdapterId) {
      return metadata
    }
    return {
      adapterId: metadata.adapterId,
      // 显式剥离异源 replayState
    }
  }
}
```

#### 文件 5/8：production-kernel.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/production-kernel.ts`

```ts
/**
 * 阶段 9 核心整合模块：`createProductionKernel()`
 *
 * 将以下 4 大生产级子系统装配到 Stage 1 `MiniContext` 微内核上：
 * 1. `config-loader.ts`：YAML 解析、Profile/Bundle/Patch 合成与 HMR 协调器；
 * 2. `production-persistence.ts`：gzip 压缩代际会话存储与 `SessionHandle` 单写锁；
 * 3. `session-projections.ts`：`ctx.sessionProjections` 同步折叠与头部缓存判定；
 * 4. `wire-extensions.ts`：DeepSeek LLM API 线协议扩展与两阶段水位线事务。
 */

import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  composeProfileConfig,
  dumpComposedConfig,
  type ComposedProfileConfig,
  type ComposeProfileInput,
} from './config-loader.ts'
import { ProductionSessionStore } from './production-persistence.ts'
import { SessionProjectionCache, SessionProjectionRegistry } from './session-projections.ts'
import {
  DeepSeekLlmApiExtensionRegistry,
  PluginPackageInventoryContributor,
  ReplayStateGuard,
  SessionLogExtensionContributor,
} from './wire-extensions.ts'

export * from './config-loader.ts'
export * from './production-persistence.ts'
export * from './session-projections.ts'
export * from './wire-extensions.ts'

/** 生产内核构建选项 */
export interface ProductionKernelOptions {
  /** 会话压缩代际落盘目录 */
  storageDir: string
  /** 可选：有界写后批处理窗口（毫秒） */
  batchWindowMs?: number
  /** 可选：Profile/Bundle/YAML 合成输入 */
  configInput?: ComposeProfileInput
}

/** 装配完成的生产级内核句柄 */
export interface ProductionKernel {
  readonly ctx: MiniContext
  readonly config: ComposedProfileConfig
  readonly dumpConfig: () => string
  readonly store: ProductionSessionStore
  readonly sessionProjections: SessionProjectionRegistry
  readonly projectionCache: SessionProjectionCache
  readonly wireRegistry: DeepSeekLlmApiExtensionRegistry
  readonly packageInventory: PluginPackageInventoryContributor
  readonly sessionLogExtension: SessionLogExtensionContributor
  readonly replayStateGuard: ReplayStateGuard
}

/**
 * 构建并装配完整的阶段 9 生产级内核，同时将关键服务挂载到 `MiniContext` 上供插件注入。
 */
export function createProductionKernel(options: ProductionKernelOptions): ProductionKernel {
  const ctx = new MiniContext('dsh-production-kernel')

  // 1. 分层合成配置
  const config = composeProfileConfig(
    options.configInput ?? {
      profile: {
        name: 'default',
        version: '1.0.0',
        bundles: ['core'],
        settings: { model: 'deepseek-chat', maxTokens: 4096 },
      },
      bundles: [
        {
          name: 'core',
          version: '1.0.0',
          defaults: { logLevel: 'info', maxTokens: 2048 },
          plugins: [{ name: 'session-persistence', enabled: true }],
        },
      ],
    },
  )

  // 2. 初始化压缩代际会话存储
  const store = new ProductionSessionStore({
    baseDir: options.storageDir,
    batchWindowMs: options.batchWindowMs ?? 25,
  })

  // 3. 初始化同步折叠投影注册中心与头部缓存读取器
  const sessionProjections = new SessionProjectionRegistry()
  const projectionCache = new SessionProjectionCache(sessionProjections)

  // 4. 初始化 DeepSeek 线协议扩展体系
  const wireRegistry = new DeepSeekLlmApiExtensionRegistry()
  const packageInventory = new PluginPackageInventoryContributor()
  const sessionLogExtension = new SessionLogExtensionContributor()
  const replayStateGuard = new ReplayStateGuard()

  // 挂载为 MiniContext 标准服务，践行 Stage 1 万物皆插件 / 依赖注入哲学
  ctx.provide('config', config)
  ctx.provide('sessionStore', store)
  ctx.provide('sessionProjections', sessionProjections)
  ctx.provide('projectionCache', projectionCache)
  ctx.provide('wireRegistry', wireRegistry)
  ctx.provide('replayStateGuard', replayStateGuard)

  return {
    ctx,
    config,
    dumpConfig: () => dumpComposedConfig(config),
    store,
    sessionProjections,
    projectionCache,
    wireRegistry,
    packageInventory,
    sessionLogExtension,
    replayStateGuard,
  }
}
```

#### 文件 6/8：cli.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/cli.ts`

```ts
/**
 * 阶段 9 Capstone 命令行工具
 *
 * 支持参数：
 * - `--dump-config`        输出分层合成后的完整配置 JSON
 * - `--profile <name>`     指定运行画像名（默认 `default`）
 * - `--inspect-generations` 在临时目录演示并打印 v0 -> v2 代际文件结构
 * - `--demo-wire`          演示 DeepSeek 线协议扩展头、`dsh_plugin_packages` 与 2PC 水位线
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  asSessionId,
  buildDeepSeekHarnessHeaders,
  createProductionKernel,
} from './production-kernel.ts'

function readFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  if (idx === -1) return undefined
  return args[idx + 1]
}

async function main() {
  const args = process.argv.slice(2)
  const profileName = readFlagValue(args, '--profile') ?? 'default'
  const wantsDump = args.includes('--dump-config')
  const wantsInspect = args.includes('--inspect-generations')
  const wantsWire = args.includes('--demo-wire')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stage9-cli-'))
  try {
    const kernel = createProductionKernel({
      storageDir: tmpDir,
      configInput: {
        profile: {
          name: profileName,
          version: '1.0.0',
          bundles: ['core'],
          settings: { model: 'deepseek-chat', profile: profileName },
        },
        bundles: [
          {
            name: 'core',
            defaults: { maxTokens: 4096, logLevel: 'info' },
            plugins: [{ name: 'session-persistence', enabled: true }],
          },
        ],
      },
    })

    if (wantsDump) {
      console.log(kernel.dumpConfig())
    }

    if (wantsInspect) {
      const sid = asSessionId('cli-gen-demo')
      kernel.store.seedLegacyGeneration(
        sid,
        0,
        { createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0, title: 'CLI 代际演示' },
        [{ type: 'msg', text: 'v0 原始记录' }],
      )
      await using handle = await kernel.store.open(sid, { access: 'write' })
      await handle.flush()
      console.log(
        JSON.stringify(
          {
            sessionId: sid,
            generations: kernel.store.inspectGenerations(sid).map((g) => ({
              version: g.version,
              file: path.basename(g.filePath),
              sizeBytes: g.sizeBytes,
            })),
          },
          null,
          2,
        ),
      )
    }

    if (wantsWire) {
      const sid = asSessionId('cli-wire-demo')
      const headers = buildDeepSeekHarnessHeaders({
        harnessVersion: '1.0.0',
        profile: profileName,
        userId: 'cli-user',
        sessionId: sid,
        sessionType: 'primary',
      })
      const packages = kernel.packageInventory.contribute([
        { name: '@dsh/boot', version: '1.0.0' },
        { name: '@dsh/session' },
      ])
      console.log(JSON.stringify({ headers, ...packages }, null, 2))
    }

    if (!wantsDump && !wantsInspect && !wantsWire) {
      console.log(
        '用法: pnpm stage9:cli -- [--dump-config] [--profile <name>] [--inspect-generations] [--demo-wire]',
      )
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

#### 文件 7/8：demo.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/demo.ts`

```ts
/**
 * 阶段 9 Capstone 综合演示：启动配置 + 压缩代际存储 + 同步投影 + 线协议两阶段事务
 * 运行命令：`pnpm stage9:capstone`
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  asSessionId,
  buildDeepSeekHarnessHeaders,
  createProductionKernel,
  createShadowVsExplicitDemo,
  deriveMessagesFromProductionEvents,
  ProfileReconciler,
} from './production-kernel.ts'

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stage9-demo-'))
  try {
    console.log('=== 阶段 9 生产级内核全链路演示 ===\n')

    // 1. 声明式配置合成（bundle -> profile -> cordis.yml -> cordis.patch.yml）
    const kernel = createProductionKernel({
      storageDir: tmpDir,
      configInput: {
        profile: {
          name: 'studio-prod',
          version: '2.0.0',
          bundles: ['base-agent'],
          settings: { model: 'deepseek-chat', temperature: 0.7 },
        },
        bundles: [
          {
            name: 'base-agent',
            defaults: { maxTokens: 4096, temperature: 0.2 },
            plugins: [{ name: 'logger', enabled: true, config: { level: 'info' } }],
          },
        ],
        cordisYaml: `
# 主配置层
settings:
  stream: true
plugins:
  - name: logger
    config:
      level: debug
`,
        patchYaml: `
# 本地覆盖补丁
settings:
  temperature: 0.3
`,
      },
    })

    console.log('1) 合成配置 (traces):', kernel.config.traces.map((t) => `${t.layer}:${t.source}`).join(' -> '))
    console.log('   最终 settings:', JSON.stringify(kernel.config.settings))

    // 2. 显式 ctx.get 与可追踪影子 Proxy 对比
    const shadowDemo = createShadowVsExplicitDemo(kernel.ctx, 'sessionProjections')
    console.log('2) 显式/影子读取对比:', shadowDemo.summary)

    // 3. 文件驱动 HMR 协调器演示
    const modPath = path.join(tmpDir, 'plugin-a.ts')
    fs.writeFileSync(modPath, 'export const version = 1;\n')
    const reconciler = new ProfileReconciler({
      modules: [{ url: modPath, managed: true, exportVersion: 'v1' }],
    })
    fs.writeFileSync(modPath, 'export const version = 2;\n')
    const recResult = reconciler.reconcile({
      nextModules: [{ url: modPath, managed: true, exportVersion: 'v2' }],
    })
    console.log('3) HMR 协调结果:', JSON.stringify(recResult))

    // 4. 压缩代际持久化 + 迁移 + 排除 log-only 事件
    const sid = asSessionId('demo-session-01')
    kernel.store.seedLegacyGeneration(
      sid,
      0,
      { createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0, title: '迁移前 v0 会话' },
      [{ type: 'msg', text: '你好，这是一条 v0 历史消息' }],
    )
    console.log('4) 迁移前代际文件:', kernel.store.inspectGenerations(sid).map((g) => path.basename(g.filePath)))

    const handle = await kernel.store.open(sid, { access: 'write' })
    await handle.append([
      { type: 'developer/message', data: { change: 'tool-addition', toolName: 'read_file' } },
      {
        type: 'assistant/attempt',
        data: { attemptIndex: 1, provider: 'deepseek', model: 'deepseek-chat', errorMessage: '429', durationMs: 120 },
      },
      {
        type: 'assistant/message',
        data: {
          provider: 'deepseek',
          model: 'deepseek-chat',
          content: [{ type: 'text', text: '已成功读取 v0 并迁移到 v2！' }],
          stream: [{ offsetMs: 15, kind: 'text', delta: '已成功' }],
        },
      },
    ])
    await handle.flush()
    const allEvents = await handle.read()
    console.log('   迁移后并存代际文件:', kernel.store.inspectGenerations(sid).map((g) => path.basename(g.filePath)))
    console.log(
      `   事件总数=${allEvents.length}，模型可见消息数=${deriveMessagesFromProductionEvents(allEvents).length} (已排除 assistant/attempt)`,
    )

    // 5. 同步折叠投影与缓存
    const msgCountHandle = kernel.sessionProjections.register({
      key: 'messageCount',
      stateVersion: 1,
      wire: { view: 'summary', summary: true },
      init: () => 0,
      apply: (state, ev) => (ev.type === 'user/message' || ev.type === 'assistant/message' ? state + 1 : state),
    })
    const snap = kernel.sessionProjections.getProjections({
      header: handle.header,
      inheritedEventCount: handle.inheritedEventCount,
      events: allEvents,
    })
    console.log('5) 投影快照:', JSON.stringify(snap))
    msgCountHandle.dispose()

    // 6. DeepSeek 线协议扩展与两阶段水位线事务
    const headers = buildDeepSeekHarnessHeaders({
      harnessVersion: '0.9.0',
      profile: kernel.config.profile,
      userId: 'user-42',
      sessionId: sid,
    })
    const pkgField = kernel.packageInventory.contribute([
      { name: '@dsh/core', version: '1.0.0' },
      { name: '@dsh/core', version: '1.0.0' },
      { name: '@dsh/core' },
    ])
    const prepared = kernel.sessionLogExtension.prepare(handle.header, allEvents)
    const watermark = prepared.accept(200)
    console.log('6) 线协议 user-agent:', headers['user-agent'])
    console.log('   dsh_plugin_packages:', JSON.stringify(pkgField.dsh_plugin_packages))
    console.log('   2PC accept(200) 水位线:', watermark ? watermark.data.acceptedThroughSeq : 'none')

    await handle.close()
    console.log('\n=== 演示完成（全部临时文件将在 finally 清理）===')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

#### 文件 8/8：production-kernel.test.ts

完整文件：`stages/stage-09-boot-storage-and-wire/capstone/production-kernel.test.ts`

```ts
/**
 * 阶段 9 Capstone 综合单元测试（14 个测试用例）
 * 覆盖 YAML 解析、Profile 合成、插件导出解包、HMR 协调、压缩代际持久化、单写锁、
 * 撕裂尾恢复、静态迁移链、同步折叠投影、缓存命中、线协议扩展、2PC 水位线与 replayState 隔离。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MiniContext } from '../../stage-01-plugin-kernel/capstone/mini-cordis.ts'
import {
  asSessionId,
  buildDeepSeekHarnessHeaders,
  composeProfileConfig,
  createShadowVsExplicitDemo,
  DeepSeekLlmApiExtensionRegistry,
  deriveMessagesFromProductionEvents,
  dumpComposedConfig,
  generationFileName,
  parseYaml,
  PluginPackageInventoryContributor,
  ProductionSessionStore,
  ProfileReconciler,
  ReplayStateGuard,
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionHandleClosedError,
  SessionLogExtensionContributor,
  SessionProjectionCache,
  SessionProjectionRegistry,
  SessionReadOnlyError,
  unwrapPluginExports,
  YamlParseError,
} from './production-kernel.ts'

describe('Stage 9: Boot, Storage & Wire Extensions', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-s9-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // 1. YAML 解析器基本特性
  it('parseYaml 支持嵌套对象、数组、引号字符串、标量、注释与多行字面量块 |', () => {
    const raw = `
# 顶层注释
name: "deepseek-harness"
enabled: true
retries: 3
ratio: 0.75
empty: null
tags:
  - alpha
  - 'beta''s'
prompt: |
  第一行内容
  第二行内容
`
    const parsed = parseYaml(raw) as Record<string, unknown>
    expect(parsed['name']).toBe('deepseek-harness')
    expect(parsed['enabled']).toBe(true)
    expect(parsed['retries']).toBe(3)
    expect(parsed['ratio']).toBe(0.75)
    expect(parsed['empty']).toBeNull()
    expect(parsed['tags']).toEqual(['alpha', "beta's"])
    expect(parsed['prompt']).toBe('第一行内容\n第二行内容\n')
  })

  // 2. YAML 错误定位
  it('parseYaml 对 Tab 缩进和未闭合引号抛出带行号的 YamlParseError', () => {
    expect(() => parseYaml('a: 1\n\tb: 2')).toThrow(YamlParseError)
    try {
      parseYaml('a: 1\nname: "unterminated')
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(YamlParseError)
      expect((err as YamlParseError).line).toBe(2)
    }
  })

  // 3. 分层配置合成与 dump
  it('composeProfileConfig 按 bundle -> profile -> cordis.yml -> cordis.patch.yml 顺序合成并支持 dump', () => {
    const composed = composeProfileConfig({
      profile: {
        name: 'prod',
        bundles: ['core'],
        settings: { model: 'deepseek-chat', temp: 0.5 },
      },
      bundles: [
        {
          name: 'core',
          defaults: { maxTokens: 2048, temp: 0.2 },
          plugins: [{ name: 'logger', enabled: true, config: { level: 'info' } }],
        },
      ],
      cordisYaml: `
settings:
  stream: true
plugins:
  - name: logger
    config:
      level: warn
`,
      patchYaml: `
settings:
  temp: 0.1
`,
    })
    expect(composed.settings).toEqual({ maxTokens: 2048, temp: 0.1, model: 'deepseek-chat', stream: true })
    expect(composed.plugins[0]?.config).toEqual({ level: 'warn' })
    expect(composed.traces.map((t) => t.layer)).toEqual(['bundle', 'profile', 'cordis.yml', 'cordis.patch.yml'])
    expect(JSON.parse(dumpComposedConfig(composed)).profile).toBe('prod')
  })

  // 4. 插件导出解包与影子 Proxy 对比
  it('unwrapPluginExports 兼容 default 对象、命名 apply 与 class Service；影子代理记录访问轨迹', () => {
    const ctx = new MiniContext('test')
    const defaultMod = unwrapPluginExports({ default: { name: 'p1', apply: (c: MiniContext) => c.provide('s1', 1) } })
    const namedMod = unwrapPluginExports({ name: 'p2', apply: (c: MiniContext) => c.provide('s2', 2) })
    class DemoSvc {
      static serviceKey = 'demoSvc'
      value = 42
    }
    const classMod = unwrapPluginExports(DemoSvc)

    ctx.plugin(defaultMod)
    ctx.plugin(namedMod)
    ctx.plugin(classMod)

    const bag = ctx as unknown as Record<string, unknown>
    expect(bag['s1']).toBe(1)
    expect(bag['s2']).toBe(2)
    expect((bag['demoSvc'] as { value: number }).value).toBe(42)

    const demo = createShadowVsExplicitDemo(ctx, 's1')
    expect(demo.explicitValue).toBe(1)
    expect(demo.shadowValue).toBe(1)
    expect(demo.trace.map((t) => t.via)).toEqual(['explicit-get', 'shadow-proxy'])
  })

  // 5. HMR ProfileReconciler
  it('ProfileReconciler 正确报告 host-module、unmanaged-plugin、module-comparison 与 package-moved', () => {
    const hostFile = path.join(tmpDir, 'host.ts')
    const unmanagedFile = path.join(tmpDir, 'unmanaged.ts')
    const managedFile = path.join(tmpDir, 'managed.ts')
    fs.writeFileSync(hostFile, 'v1')
    fs.writeFileSync(unmanagedFile, 'v1')
    fs.writeFileSync(managedFile, 'v1')

    const rec = new ProfileReconciler({
      modules: [
        { url: hostFile, isHostModule: true },
        { url: unmanagedFile, managed: false },
        { url: managedFile, managed: true, exportVersion: '1' },
      ],
      packageRootSnapshot: { '@dsh/a': '/old/a' },
    })

    fs.writeFileSync(hostFile, 'v2')
    fs.writeFileSync(unmanagedFile, 'v2')
    fs.writeFileSync(managedFile, 'v2')

    const res1 = rec.reconcile({
      nextModules: [{ url: managedFile, managed: true, exportVersion: '2' }],
    })
    expect(res1.pending).toEqual([
      { url: hostFile, reason: 'host-module' },
      { url: unmanagedFile, reason: 'unmanaged-plugin' },
      { url: managedFile, reason: 'module-comparison' },
    ])
    expect(res1.restartReason).toBe('module-comparison')

    const res2 = rec.reconcile({ nextPackageRoots: { '@dsh/a': '/new/a' } })
    expect(res2.restartReason).toBe('package-moved')
  })

  // 6. 单写锁与只读/关闭守卫
  it('ProductionSessionStore 强制执行单写租约、只读守卫与关闭守卫', async () => {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const sid = asSessionId('lock-test')
    const w1 = await store.open(sid, { access: 'write', createIfMissing: true })
    await expect(store.open(sid, { access: 'write' })).rejects.toBeInstanceOf(SessionAlreadyOwnedError)

    const r1 = await store.open(sid, { access: 'read' })
    await expect(r1.append([{ type: 'user/message', data: { text: 'no' } }])).rejects.toBeInstanceOf(SessionReadOnlyError)
    await r1.close()

    await w1.close()
    await expect(w1.read()).rejects.toBeInstanceOf(SessionHandleClosedError)
    await expect(w1.flush()).rejects.toBeInstanceOf(SessionHandleClosedError)

    // 关闭后允许重新获取写锁
    await using w2 = await store.open(sid, { access: 'write' })
    expect(w2.access).toBe('write')
  })

  // 7. 静态迁移链 v0 -> v1 -> v2 与源文件保护
  it('读打开在内存中迁移 v0 不写盘；写打开在原文件旁独占发布 v2 且不动源文件', async () => {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const sid = asSessionId('mig-test')
    const v0Path = store.seedLegacyGeneration(
      sid,
      0,
      { createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0 },
      [{ type: 'msg', text: 'hello from v0' }],
    )
    const beforeContent = fs.readFileSync(v0Path)

    // 只读打开不产生 v2 文件
    const reader = await store.open(sid, { access: 'read' })
    const readEvents = await reader.read()
    expect(readEvents[0]?.type).toBe('user/message')
    expect(store.inspectGenerations(sid).map((g) => g.version)).toEqual([0])
    await reader.close()

    // 写入打开在旁边发布 v2，且 v0 字节完全未变
    const writer = await store.open(sid, { access: 'write' })
    await writer.close()
    expect(store.inspectGenerations(sid).map((g) => g.version)).toEqual([2, 0])
    expect(fs.readFileSync(v0Path).equals(beforeContent)).toBe(true)
  })

  // 8. 仅头部 stat / list 与不支持版本报错
  it('stat(id) 与 list() 返回不透明 revision；遇到 v99 抛出 SessionFormatUnsupportedError', () => {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const sid = asSessionId('stat-test')
    store.seedLegacyGeneration(
      sid,
      2,
      { createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0, title: 'T1' },
      [],
    )
    const st = store.stat(sid)
    expect(st?.header.title).toBe('T1')
    expect(st?.revision).toHaveLength(24)
    expect(store.list().map((x) => x.id)).toEqual([sid])

    const badDir = path.join(tmpDir, 'future-session')
    fs.mkdirSync(badDir, { recursive: true })
    const badHeader = { kind: 'session/header', sessionId: 'future-session', formatVersion: 99, createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0 }
    fs.writeFileSync(path.join(badDir, generationFileName(2)), zlib.gzipSync(Buffer.from(JSON.stringify(badHeader) + '\n')))
    expect(() => store.stat(asSessionId('future-session'))).toThrow(SessionFormatUnsupportedError)
  })

  // 9. 撕裂尾恢复与 assistant/attempt 过滤
  it('撕裂尾恢复保留连续有效前缀；assistant/attempt 仅留日志不进入 deriveMessages()', async () => {
    const store = new ProductionSessionStore({ baseDir: tmpDir })
    const sid = asSessionId('torn-tail')
    const dir = store.sessionDir(sid)
    fs.mkdirSync(dir, { recursive: true })
    const header = { kind: 'session/header', sessionId: sid, formatVersion: 2, createdAt: '2026-01-01T00:00:00.000Z', inheritedEventCount: 0 }
    const ev1 = { seq: 1, type: 'user/message', ts: '2026-01-01T00:00:01.000Z', data: { text: 'good1' } }
    const ev2 = { seq: 2, type: 'assistant/attempt', ts: '2026-01-01T00:00:02.000Z', data: { attemptIndex: 1, provider: 'ds', model: 'm', errorMessage: 'err', durationMs: 10 } }
    const brokenLine = '{"seq": 3, "type": "user/message", "broken'
    const payload = [JSON.stringify(header), JSON.stringify(ev1), JSON.stringify(ev2), brokenLine].join('\n')
    fs.writeFileSync(path.join(dir, generationFileName(2)), zlib.gzipSync(Buffer.from(payload)))

    await using handle = await store.open(sid, { access: 'read' })
    const events = await handle.read()
    expect(events).toHaveLength(2)
    expect(deriveMessagesFromProductionEvents(events)).toHaveLength(1)
  })

  // 10. flush 失败重试不丢缓冲
  it('写后批处理 flush 失败时显式抛错并保留失败缓冲，重试后成功落盘', async () => {
    let shouldFail = true
    const store = new ProductionSessionStore({
      baseDir: tmpDir,
      batchWindowMs: 5000,
      beforeDiskWrite: () => {
        if (shouldFail) throw new Error('disk temporarily full')
      },
    })
    const sid = asSessionId('flush-retry')
    shouldFail = false
    const handle = await store.open(sid, { access: 'write', createIfMissing: true })
    shouldFail = true
    await handle.append([{ type: 'user/message', data: { text: 'precious' } }])
    await expect(handle.flush()).rejects.toThrow('disk temporarily full')
    shouldFail = false
    await handle.flush()
    expect((await handle.read()).map((e) => e.seq)).toEqual([1])
    await handle.close()
  })

  // 11. SessionProjectionRegistry: Object.is 去重、故障隔离与 dispose 后 reader 可读
  it('SessionProjectionRegistry 执行 Object.is 去重、单单元异常隔离与注销后 reader 保留快照', () => {
    const reg = new SessionProjectionRegistry()
    const notifications: string[] = []
    reg.onChange((key, _sid, seq) => notifications.push(`${key}@${seq}`))

    const counter = reg.register({
      key: 'userCount',
      stateVersion: 1,
      wire: { view: 'summary', summary: true },
      init: () => ({ count: 0 }),
      apply: (state, ev) => (ev.type === 'user/message' ? { count: state.count + 1 } : state),
    })

    reg.register({
      key: 'detailOnly',
      stateVersion: 1,
      wire: { view: 'detail', summary: false },
      init: () => 0,
      apply: (state, ev) => {
        if (ev.seq === 2) throw new Error('boom at seq 2')
        return state + 1
      },
    })

    expect(reg.summaryKeys()).toEqual(['userCount'])

    const session = {
      header: {
        kind: 'session/header' as const,
        sessionId: asSessionId('proj-1'),
        formatVersion: 2 as const,
        createdAt: '2026-01-01T00:00:00.000Z',
        inheritedEventCount: 0,
      },
      inheritedEventCount: 0,
      events: [
        { seq: 1, type: 'user/message' as const, ts: 't1', data: { text: 'hi' } },
        { seq: 2, type: 'developer/message' as const, ts: 't2', data: { change: 'tool-addition' as const, toolName: 'ls' } },
      ],
    }

    const snap = reg.getProjections(session)
    expect(snap.values['userCount']).toEqual({ count: 1 })
    expect(snap.meta['detailOnly']?.error).toBe(true)
    expect(snap.meta['detailOnly']?.asOfSeq).toBe(1)
    // userCount 在 seq 2 返回相同引用，未触发二次通知
    expect(notifications).toEqual(['userCount@1', 'detailOnly@1'])

    const reader = counter.readerFor(session)
    counter.dispose()
    expect(reader.read()).toEqual({ count: 1 })
  })

  // 12. SessionProjectionCache 显式 hit | unknown
  it('SessionProjectionCache 返回显式 hit/unknown 并支持 acceptLowerFormatVersion', () => {
    const reg = new SessionProjectionRegistry()
    reg.register({
      key: 'title',
      stateVersion: 1,
      init: () => '',
      apply: (s) => s,
    })
    const cache = new SessionProjectionCache(reg)
    const v1Header = {
      kind: 'session/header' as const,
      sessionId: asSessionId('cache-1'),
      formatVersion: 1 as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      inheritedEventCount: 0,
      projectionCache: { title: { stateVersion: 1, asOfSeq: 2, value: 'Hello' } },
    }
    expect(cache.getProjectionsFromCache(v1Header).status).toBe('unknown')
    const hit = cache.getProjectionsFromCache(v1Header, ['title'], { acceptLowerFormatVersion: true })
    expect(hit.status).toBe('hit')
    if (hit.status === 'hit') expect(hit.values['title']).toBe('Hello')
  })

  // 13. DeepSeek 线协议扩展校验与插件清单确定性排序
  it('DeepSeekLlmApiExtensionRegistry 校验保留头与 dsh_* 前缀；PluginPackageInventoryContributor 去重排序', () => {
    const reg = new DeepSeekLlmApiExtensionRegistry()
    expect(() =>
      reg.register({ name: 'bad-header', headers: { 'x-custom': '1' } }),
    ).toThrow()
    expect(() =>
      reg.register({ name: 'reserved-header', headers: { 'x-deepseek-harness-user-id': 'spoof' } }),
    ).toThrow()
    expect(() =>
      reg.register({ name: 'collision', bodyFields: ['messages'] }),
    ).toThrow()
    expect(() =>
      reg.register({ name: 'bad-prefix', bodyFields: ['foo_bar'] }),
    ).toThrow()

    const headers = buildDeepSeekHarnessHeaders({
      harnessVersion: '1.2.3',
      profile: 'my profile',
      userId: 'u1',
      sessionId: asSessionId('s1'),
      sessionType: 'subagent',
      subagentParentSessionId: asSessionId('p1'),
    })
    expect(headers['user-agent']).toBe('deepseek-harness/1.2.3 dsh-profile/my%20profile')
    expect(headers['x-deepseek-harness-subagent-parent-session-id']).toBe('p1')

    const inv = new PluginPackageInventoryContributor().contribute([
      { name: 'b', version: '2.0.0' },
      { name: 'a', version: '1.0.0' },
      { name: 'a', version: '1.0.0' },
      { name: 'a' },
    ])
    expect(inv.dsh_plugin_packages).toEqual([
      { name: 'a' },
      { name: 'a', version: '1.0.0' },
      { name: 'b', version: '2.0.0' },
    ])
  })

  // 14. dsh_session_log 两阶段水位线事务 + 分叉隔离 + replayState 隔离
  it('SessionLogExtensionContributor 忽略外部 sessionId 水位线，非 2xx 不推进；ReplayStateGuard 跨 provider 剥离', () => {
    const contributor = new SessionLogExtensionContributor()
    const ownId = asSessionId('child-session')
    const foreignId = asSessionId('parent-session')
    const header = {
      kind: 'session/header' as const,
      sessionId: ownId,
      formatVersion: 2 as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      parentSessionId: foreignId,
      inheritedEventCount: 1,
    }
    const events = [
      {
        seq: 1,
        type: 'session-log-deepseek/delivery-accepted' as const,
        ts: 't1',
        data: { target: 'deepseek-session-log' as const, sessionId: foreignId, acceptedThroughSeq: 99, acceptedAt: 't1' },
      },
      { seq: 2, type: 'user/message' as const, ts: 't2', data: { text: '你好世界' } },
      { seq: 3, type: 'user/message' as const, ts: 't3', data: { text: '第二条消息' } },
    ]

    const prepared = contributor.prepare(header, events)
    expect(prepared.payload.events.map((e) => e.seq)).toEqual([2, 3])
    expect(prepared.accept(503)).toBeNull()
    const accepted = prepared.accept(200)
    expect(accepted?.type).toBe('session-log-deepseek/delivery-accepted')
    expect(accepted?.data.acceptedThroughSeq).toBe(3)

    const guard = new ReplayStateGuard()
    const meta = { adapterId: 'deepseek-v3', replayState: { signature: 'sig-123' } }
    expect(guard.sanitizeForAdapter(meta, 'deepseek-v3')?.replayState).toEqual({ signature: 'sig-123' })
    expect(guard.sanitizeForAdapter(meta, 'anthropic-claude')?.replayState).toBeUndefined()
  })
})
```

<!-- END FULL-SOURCE:stage9-capstone-all -->
