# 2.3 JSONL 追加落盘、崩溃尾部修复与 `v0 → v1` 版本无损迁移

> **本讲目标**：让 Agent 的会话记录真正扛住进程重启和格式升级。读完本讲，你会掌握 JSONL 顺序追加的工程取舍、突然断电或 `SIGKILL` 后如何修复未闭合轮次，以及 `deepseek-harness` 的 **generation 选择（`session.jsonl[.zstd]` → 小写 `session.vN.jsonl[.zstd]`）与相邻版本排他迁移（`vN → vN+1`）** 策略。
>
> **配套实验**：`pnpm stage2:ex3` & `pnpm stage2:ex4`

---

## 1. 一次断电写坏整个 `session.json` 之后

如果持久化写成这样：

```ts
// 反模式：每次追加一条事件，就把整个历史文件重新序列化并覆盖写盘
function save(session: Session) {
  fs.writeFileSync('session.json', JSON.stringify(session.events(), null, 2))
}
```

只要会话跑到 400 条事件（带几十次读文件输出，体积涨到 5 MB），三个问题就会一起找上门：

1. **写放大**：每次只新增 200 字节，却要全量序列化并覆写 5 MB。
2. **崩溃即全文件损坏**：`writeFileSync` 写到一半断电，`session.json` 变成半截 JSON，连第 1 条历史都打不开。
3. **无法流式按行读取**：必须等整个 JSON 数组闭合才能解析。

### JSONL（JSON Lines）的取舍

JSONL 规则很简单：**每行是一个独立的合法 JSON 对象，行与行之间用 `\n` 分隔。**

```jsonl
{"_header":true,"id":"crash-demo","meta":{}}
{"seq":0,"time":1798288900000,"type":"turn/start","data":{"turn":1}}
{"seq":1,"time":1798288900012,"type":"user/message","data":{...},"surfaceOp":{"op":"append"}}
```

- **单次追加 `O(1)`**：每次只需 `fs.appendFileSync(file, line + '\n')`，耗时与历史长度无关。
- **故障局部化**：哪怕最糟情况最后一行只写了一半，前面 399 行完整记录依然可以恢复。
- **工具友好**：`tail -f`、`grep`、`jq` 都能直接查现场。

代价同样明确：JSONL 没有内建索引，做跨会话全文检索和按范围随机读取时不如 SQLite（第 8 节会对比两者）。

![阶段 2：Session Fork 分叉界碑、崩溃尾部修复与 v0 → v1 无损迁移](/images/stage2-fork-and-migration.svg)

---

## 2. 拆解 `JsonlSessionStore`：绑定追加与崩溃尾部修复

打开 `stages/stage-02-session-log/capstone/session-engine.ts` 中的 `JsonlSessionStore`：

```ts
/** 绑定会话到磁盘 JSONL：首写 header + 种子事件，后续每条新事件 O(1) 行追加 */
attach(session: Session): () => void {
  const file = this.filePath(session.id)
  // 1. 文件不存在时一次性写入元数据头与已有种子事件
  if (!fs.existsSync(file)) {
    const header = JSON.stringify({ _header: true, id: session.id, meta: session.meta })
    const lines = [header, ...session.events().map((ev) => JSON.stringify(ev))]
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  }
  // 2. 订阅实时追加事件，同步 append 单行 JSONL 并返回退订函数
  return session.subscribe((ev) => {
    fs.appendFileSync(file, `${JSON.stringify(ev)}\n`, 'utf8')
  })
}
```

### 文件名清洗与显式版本号

```ts
/** 清洗会话 ID 防止路径穿越，并将 schema 版本号 `.v1` 显式编入文件名 */
filePath(sessionId: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return path.join(this.baseDir, `${safeId}.v1.jsonl`)
}
```

这里顺手做了两件事：拦截 `../../` 这类路径穿越字符，并把格式版本号 `.v1` 写进文件名，方便后续做 generation 演进。

### 崩溃尾部修复：持久化层不截断，读取/恢复方补闭合

假设 Agent 在第 2 轮刚落盘 `turn/start { turn: 2 }` 和 `user/message`，笔记本突然没电。下次重启打开文件时，日志长这样：

```text
seq=0: turn/start { turn: 1 }
seq=1: user/message
seq=2: assistant/message
seq=3: turn/end   { turn: 1, reason: 'completed' }
seq=4: turn/start { turn: 2 }        <-- 打开了第 2 轮
seq=5: user/message                  <-- 后面再没有 turn/end！进程死在了这里
```

如果不收尾就继续跑，日志里会出现连续两个 `turn/start` 而没有 `turn/end`，依赖括号配对的状态机（耗时统计、UI 时间线）都会错位。教学版 `repairInterruptedTurn()` 用**纯追加（不删原事件）**方式补齐：

```ts
/** 扫描日志尾部，若发现未闭合的 turn/start，纯追加合成收尾与 session/end-seed 界碑 */
private repairInterruptedTurn(session: Session): void {
  let openTurn: number | null = null
  // 1. 成对跟踪轮次开闭状态
  for (const ev of session.events()) {
    if (ev.type === 'turn/start') {
      openTurn = (ev.data as SessionEventMap['turn/start']).turn
    } else if (ev.type === 'turn/end') {
      openTurn = null
    }
  }
  // 2. 若仍处于打开状态，说明上次进程中途崩溃：补齐 interrupted 收尾与界碑
  if (openTurn !== null) {
    session.append('turn/end', {
      turn: openTurn,
      reason: 'interrupted',
      detail: '进程重启时自动修复未关闭的轮次',
    })
    // 分隔旧生命周期残缺状态（如未闭合 compaction/start），防止新进程死锁
    session.append('session/end-seed', {})
  }
}
```

最后追加的 `session/end-seed {}` 是一条生命周期分割线：它告诉压缩锁检查器等下游服务，“这条标记之前如果还有没闭合的 `compaction/start`，属于已经终止的上一轮进程，不要继续死锁等待”。

**生产级职责切分**（完整实现见 **[阶段 9.2（`/stages/stage-09/02-compressed-generations-and-handles`）](/stages/stage-09/02-compressed-generations-and-handles)**）：

- **持久化层**只返回物理上有效的连续前缀；遇到一次未完成的 append 留下的撕裂物理尾部（例如半截 Zstandard 帧），写路径在第一次新 append 前把已恢复的完整记录持久重写，但**绝不**替业务层截断已提交的打开轮次。
- **读取/恢复方（`agent-loop`）**在写所有权句柄下计算 `interruptedTurnClosers`——缺失的工具错误、未闭合的 `step/end`，以及合成的 `turn/end { reason: { kind: 'interrupted' } }`——作为普通批次追加回去。`interrupted` 也是唯一不由正常运行循环发出的 `TurnEndReason`。
- **并发保护**：写访问受 `SessionHandle` 单写者租约保护，第二个 `open(id, 'write')` 会以 `SessionAlreadyOwnedError` 拒绝，防止修复逻辑和活跃轮次竞速。

---

## 3. 格式升级：`session.jsonl[.zstd]` → `session.vN.jsonl[.zstd]`

任何活过半年的 Agent 都会改持久化格式。最危险的做法是“原地覆盖迁移”——读出 `demo.jsonl`，改完再 `writeFileSync('demo.jsonl', ...)`。一旦脚本里有个 Bug，用户原始档案就没法回滚了。

对 generation 管理和版本迁移，全书统一遵守三条明确纪律（我们将在 **[阶段 9.2](/stages/stage-09/02-compressed-generations-and-handles)** 升级为 gzip 压缩世代 `session.vN.jsonl.gz` 与完整的 `v0 → v1 → v2` 相邻迁移链）：

1. **命名与 generation 选择**：JSONL v0 使用 `session.jsonl[.zstd]`，v1 及后续版本统一使用小写 **`session.vN.jsonl[.zstd]`**。每次只读 `stat` 与 `list` 都会重新扫描每个会话目录，选中数值最高的规范 generation，并在**不加载事件体、不发布后继文件**的前提下转换受支持的历史 header。
2. **只做相邻纯函数迁移链（`vN → vN+1`）**：每个迁移包只负责跨越一个相邻版本（避免维护 $N^2$ 种交叉转换）。遇到未来版本直接拒绝；遇到旧版本时，只在构建时静态确定的相邻迁移链上 Decode 并组合一次。
3. **只读不落盘，写 open 排他发布，永不改删旧文件**：只读 `open()` 直接在内存里使用迁移后的当前逻辑事件，不生成新文件；写 `open()` 会先编码、校验，并在未改变的源旁边以 **`flag: 'wx'`** 排他发布最终版本命名的后继文件。**已提交的 generation 文件绝不重命名、替换或删除。**

下面这幅图下半部分也标出了这一世代演进约束：

![阶段 2：Append-Only 日志、surfaceOp 替换与持久化世代演进](/images/stage2-surface-replace-walkthrough.svg)

看看教学版 `stages/stage-02-session-log/capstone/format-migration.ts` 的落地代码：

```ts
// 构造带 schema 版本号（formatVersion: 1）与迁移来源追溯的头部行
const headerLine = JSON.stringify({
  _header: true,
  formatVersion: 1,
  id: sessionId,
  meta,
  migratedFrom: path.basename(sourcePath),
})
// 拼装完整 JSONL 文本载荷（每条事件独立一行）
const payload = [headerLine, ...events.map((e) => JSON.stringify(e))].join('\n') + '\n'

// 排他创建 flag: 'wx'：若目标 v1 文件已存在，OS 原子拒绝覆盖！
fs.writeFileSync(targetPath, payload, { encoding: 'utf8', flag: 'wx' })
```

面对旧格式里无法无损映射的字段（如早期 `role: "tool"` 缺少 `toolCallId`），**不要静默丢弃**，而是降级为 `source: 'context'` 文本并记录进 `MigrationReport.warnings`。

---

## 4. 两个容易忽略的持久化细节

### 细节 A：没有 `session/end-seed` 时，未闭合 `compaction/start` 会永久卡死

如果压缩插件刚写完 `compaction/start` 进程就崩了：

- **没有 `session/end-seed`**：重启后扫描整条日志，看到有 `compaction/start` 没配 `compaction/end`，误以为“另一处正在压缩”，这个会话以后再也无法压缩。
- **有 `session/end-seed`**：只检查**最后一条 `session/end-seed` 之后**的未匹配 `compaction/start`，旧生命周期的残缺锁自动失效。

### 细节 B：有界 write-behind 窗口与 `flush()` 耐久屏障

在官方 `dsh` 中，`session/event` 是同步通知。持久化后端不会每来一条事件就阻塞主循环做磁盘 fsync，而是按会话 ID 把事件放进活跃写句柄的有界 write-behind 窗口（第一个待处理事件开启固定截止时间，后续加入不重置它），窗口到期后启动一次持久化 `append`；只有 `flush()` 承诺已确认的批次真正落盘，可供其他进程看见。

顺手记一条 V8 内存防坑规则：如果事件 `meta` 里要长期保留来自 16 MB 文件文本的 200 字符摘录，V8 的 `slice`/`substring`（长度 >= 13）可能持续引用整块父字符串。保留前先用 `Buffer.from(text, 'utf16le').toString('utf16le')` 拷贝一次，才能让大字符串正常回收。

---

## 5. 迈向生产级持久化：单写者锁、压缩世代与撕裂尾部恢复

本讲的 `JsonlSessionStore` 已经建立起仅追加写入、崩溃轮次补闭合与 `flag: 'wx'` 排他迁移的核心模型。到了 **[阶段 9.2（`/stages/stage-09/02-compressed-generations-and-handles`）](/stages/stage-09/02-compressed-generations-and-handles)**，我们会把这套存储层进一步升级为生产级 `ctx.sessionPersistence` 服务：
- 暴露 `create`/`open`/`stat`/`list`/`export`，所有日志读写都经过带单写者锁的 `SessionHandle`（`read`/`append`/`flush`/`close`），没有平行的持久化事件类型。
- 支持 gzip 压缩世代 `session.vN.jsonl.gz`、物理撕裂尾部（torn-tail）自动恢复，以及相邻 `v0 → v1 → v2` 迁移链。
- 只有在后续 `turn/start` 已经封住一种有限的已发布 restart 场景时，migration 才会插入缺失的 `interrupted` `turn/end`；普通未封口的中断尾部仍留给句柄消费方修复。
- `stat` 与 `list` 只读 header，无需把几十 MB 的事件体全量加载进内存。

---

## 6. 动手实验与思考题

运行本讲两份实验，验证崩溃尾部修复与 `v0 → v1` 排他迁移：

```bash
pnpm stage2:ex3   # 模拟突然断电，重启自动补齐 turn/end (interrupted)
pnpm stage2:ex4   # 精确 Fork + v0 旧文件无损迁移到 v1
```

**思考题：**
1. 对同一个目标目录连续执行两次 `migrateV0FileToV1` 会发生什么？为什么 `flag: 'wx'` 这种“会报错”的设计反而更安全？
2. 如果 `fs.appendFileSync` 在断电时只写入半行残缺 JSON，你会在 `JsonlSessionStore.open()` 里如何处理物理撕裂尾部，同时不吞掉文件中间真正的数据损坏？
3. 为什么 `dsh` 规定只读 `open()` 只在内存中跑迁移链，而**写 `open()`** 才排他发布 `session.vN.jsonl[.zstd]`？

---

## 7. 完整源码同步

（本讲完整源码由下方自动同步块提供，包含 `03-jsonl-persistence.ts`、`04-fork-and-migration.ts` 和 `format-migration.ts` 完整实现。）

<!-- BEGIN FULL-SOURCE:stage2-ex3-mig -->

### 完整可运行源码（从零复现本讲实验与迁移器）

#### 示例 2-3：JSONL 持久化与崩溃重启自动修复

完整文件：`stages/stage-02-session-log/examples/03-jsonl-persistence.ts`

```ts
/**
 * 示例 2-3：JSONL 持久化与进程崩溃恢复
 *
 * 运行：pnpm stage2:ex3
 *
 * 模拟 Agent 在第 1 轮刚写入用户消息后进程突然崩溃（没有写 turn/end），
 * 重启后 JsonlSessionStore.open() 自动检测未闭合轮次并补齐 `turn/end (interrupted)` 与 `session/end-seed`！
 */

import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { JsonlSessionStore, Session } from '../capstone/session-engine.ts'

// 1. 创建独立临时目录并初始化 JSONL 存储仓库
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-stage2-'))
const store = new JsonlSessionStore(tmpDir)

// 2. 创建会话并绑定到磁盘文件（crash-demo.v1.jsonl），此后每次 append 都会同步追加一行 JSONL
console.log('1) 创建会话并绑定 JSONL 落盘:', tmpDir)
const s1 = new Session('crash-demo')
const detach = store.attach(s1)

// 3. 写入第 1 轮开始与用户消息后，刻意不写 turn/end 就解除绑定，模拟进程突然崩溃/断电
s1.append('turn/start', { turn: 1 })
s1.append('user/message', {
  turn: 1,
  step: 1,
  message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '帮我分析一下代码...' }] },
})
detach()

// 4. 模拟重启恢复：store.open() 会扫描未闭合的 turn/start，
//    预期输出末尾自动多出 seq=2 turn/end (reason: "interrupted") 和 seq=3 session/end-seed
console.log('2) 模拟进程重启，重新打开会话并自动修复崩溃尾部...')
const recovered = store.open('crash-demo')
for (const ev of recovered.events()) {
  console.log(`  seq=${ev.seq} type=${ev.type}`, JSON.stringify(ev.data))
}

// 5. 清理本次实验产生的临时目录
fs.rmSync(tmpDir, { recursive: true, force: true })
```

#### 示例 2-4：精确 Fork 与 v0→v1 无损迁移

完整文件：`stages/stage-02-session-log/examples/04-fork-and-migration.ts`

```ts
/**
 * 示例 2-4：按 seq 精确 Fork 分叉平行宇宙 + v0 -> v1 旧格式无损迁移
 *
 * 运行：pnpm stage2:ex4
 *
 * 本实验演示两项高阶生命周期能力：
 * 1. 指定 `upToSeq` 从历史任意位置切出平行分支，并验证 `session/end-seed` 继承界碑；
 * 2. 把早期精简版 v0 `.jsonl` 文件排他迁移为规范 `.v1.jsonl`，同时保留原档案只读不动。
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { migrateV0FileToV1 } from '../capstone/format-migration.ts'
import { JsonlSessionStore, Session } from '../capstone/session-engine.ts'

// 创建独立临时目录，并在 finally 中确保清理干净
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-dsh-s2-ex4-'))

try {
  // === 实验 1：精确边界 Fork ===
  console.log('=== 1. 在指定 seq 边界 Fork 平行宇宙 ===')
  const parent = new Session('arch-main')
  parent.append('turn/start', { turn: 1 })
  parent.append('user/message', {
    turn: 1,
    step: 1,
    message: { role: 'user', id: 'u1', source: 'user', content: [{ type: 'text', text: '我们该选哪种存储引擎？' }] },
  })
  // 记录第 1 轮助手回答作为分叉点
  const forkPoint = parent.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '可以考虑 JSONL 或 SQLite。' }] },
  })
  // 主线继续推进到第 2 轮（选择了 JSONL）
  parent.append('user/message', {
    turn: 2,
    step: 1,
    message: { role: 'user', id: 'u2a', source: 'user', content: [{ type: 'text', text: '主线决定先用 JSONL' }] },
  })

  // 从 forkPoint 切出平行分支：只继承 [0, forkPoint.seq]，不包含主线的第 2 轮选择！
  const branch = parent.fork('arch-sqlite-branch', forkPoint.seq)
  branch.append('user/message', {
    turn: 2,
    step: 1,
    message: { role: 'user', id: 'u2b', source: 'user', content: [{ type: 'text', text: '分支决定验证 SQLite WAL' }] },
  })
  // 观察输出：主线与分支各自演进互不干扰，且分支日志中包含 session/end-seed { inherited: true } 界碑
  console.log('  主线最新消息:', JSON.stringify(parent.deriveMessages().at(-1)?.content))
  console.log('  分支最新消息:', JSON.stringify(branch.deriveMessages().at(-1)?.content))
  console.log('  分支是否含 session/end-seed 界碑:', branch.events().some((e) => e.type === 'session/end-seed'))

  // === 实验 2：v0 -> v1 排他无损迁移 ===
  console.log('\n=== 2. 将旧版 v0 日志无损迁移为规范 v1 格式 ===')
  const legacyPath = path.join(tmpDir, 'legacy-chat.jsonl')
  // 构造不含 _header、seq、surfaceOp 的早期精简 { role, text } 行
  const legacyLines = [
    JSON.stringify({ role: 'system', text: '你是历史版本的助手' }),
    JSON.stringify({ role: 'user', text: '老版本存的提问' }),
    JSON.stringify({ role: 'assistant', text: '老版本存的回答' }),
  ]
  fs.writeFileSync(legacyPath, `${legacyLines.join('\n')}\n`, 'utf8')

  // 执行迁移：生成同目录下的 legacy-chat.v1.jsonl（flag: 'wx' 排他创建，绝不改动原文件）
  const report = migrateV0FileToV1(legacyPath, 'legacy-chat', { label: '已迁移会话' })
  console.log('  迁移报告:', report)
  console.log('  原 v0 文件是否仍完整保留:', fs.existsSync(legacyPath))

  // 通过规范 v1 存储重新打开迁移后的会话，验证事件数与派生消息数完全自洽
  // （system/message + turn/start + user/message + assistant/message + turn/end + session/end-seed = 6 条事件，3 条可见消息）
  const store = new JsonlSessionStore(tmpDir)
  const opened = store.open('legacy-chat')
  console.log('  迁移后打开事件数:', opened.length, '| 派生消息数:', opened.deriveMessages().length)
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
```

#### 配套核心模块：format-migration.ts

完整文件：`stages/stage-02-session-log/capstone/format-migration.ts`

```ts
/**
 * 阶段 2 大作业模块：仿 dsh 的相邻版本无损迁移器（v0 -> v1）
 *
 * 对应 dsh 源码：packages/session/session-format-v2-to-v3/ 与 docs/architecture.zh.md#会话日志
 *
 * Schema 版本演进说明：
 * - v0 格式（`<sessionId>.jsonl`）：早期简化格式，无统一 `_header`，无连续 `seq`，
 *   可能只有 `{ role, text }` 或缺乏 `surfaceOp` 标记的 `{ type, data }` 行。
 * - v1 格式（`<sessionId>.v1.jsonl`）：规范事件溯源格式，首行为带 `formatVersion: 1`
 *   和 `migratedFrom` 的 `_header`，后续每行携带严格连续的 `seq`、合法 `time` 以及
 *   对消息事件补齐的 `surfaceOp: { op: 'append' }`。
 *
 * 核心安全原则：
 * 1. 旧格式文件永远视为只读历史档案，绝不原地覆盖、重命名或删除，便于出问题随时回滚。
 * 2. 核心转换 `migrateV0RecordsToV1Events` 是纯函数，与文件 I/O 解耦，便于单测和内存态预览。
 * 3. 发布新 generation 文件使用操作系统级排他创建标志（`flag: 'wx'`），防止并发迁移或重复执行踩踏。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { isSurfaceEligible, type SessionEvent, type SessionEventType, type SessionMeta } from './session-engine.ts'

/**
 * 早期简化版 v0 日志行结构：
 * 兼容两种历史形态：
 * - 形态 A：精简对话行 `{ role, text, time? }`
 * - 形态 B：雏形事件行 `{ type, data, time? }`（缺少 `seq` 或 `surfaceOp`）
 */
export interface LegacyV0Record {
  readonly role?: 'system' | 'user' | 'assistant' | 'tool'
  readonly text?: string
  readonly time?: number
  readonly type?: string
  readonly data?: Record<string, unknown>
}

/** 磁盘迁移操作完成后的结构化审计报告 */
export interface MigrationReport {
  /** 只读源 v0 文件的绝对路径 */
  readonly sourcePath: string
  /** 新发布的 v1 文件的绝对路径 */
  readonly targetPath: string
  /** 迁移对应的会话 ID */
  readonly sessionId: string
  /** 源 Schema 版本号（固定为 0） */
  readonly sourceVersion: 0
  /** 目标 Schema 版本号（固定为 1） */
  readonly targetVersion: 1
  /** 生成的规范 v1 事件总数（含末尾 `session/end-seed` 界碑） */
  readonly migratedEventCount: number
  /** 降级转换或跳过无法识别行时记录的告警列表（绝不静默吞掉问题） */
  readonly warnings: string[]
}

/**
 * 纯函数：把一组旧版 v0 记录无损转换为规范的 v1 `SessionEvent[]`。
 *
 * 转换规则：
 * 1. 若记录包含 `{ role, text }`：
 *    - `user` -> 递增轮次号，成对生成 `turn/start` 与 `user/message`（附 `surfaceOp: append`）
 *    - `assistant` -> 兜底确保轮次号 >= 1，生成 `assistant/message` 与 `turn/end (completed)`
 *    - `system` -> 生成 `system/message`（附 `surfaceOp: append`）
 *    - `tool` -> 因缺少 `toolCallId` 无法严格配对，安全降级为 `user/message (source: 'context')` 并记入 `warnings`
 * 2. 若记录包含 `{ type, data }`：
 *    - 分配连续 `seq`，并按 `isSurfaceEligible(type)` 决定是否补齐 `surfaceOp: append`
 * 3. 其他无法识别的记录：跳过并记录告警到 `warnings`。
 * 4. 在所有转换结果末尾追加 `session/end-seed {}` 界碑，分隔旧版迁移历史与未来新事件。
 *
 * @param records 从 v0 文件解析出的原始记录数组
 * @returns 规范的 v1 事件列表及转换告警列表
 */
export function migrateV0RecordsToV1Events(
  records: readonly LegacyV0Record[],
): { events: SessionEvent[]; warnings: string[] } {
  const events: SessionEvent[] = []
  const warnings: string[] = []
  // 从 0 开始严格递增，确保满足 Session 构造函数的连续 seq 不变式
  let seq = 0
  let currentTurn = 0

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!
    // 校验原始时间戳是否有限数值；缺失或异常时回退为当前时间
    const time = typeof rec.time === 'number' && Number.isFinite(rec.time) ? rec.time : Date.now()

    // 情况 A：老格式只有精简的 { role, text }
    if (rec.role && typeof rec.text === 'string') {
      if (rec.role === 'user') {
        // 1. 每条老用户消息视为新开一轮，补齐 turn/start 边界事件
        currentTurn += 1
        events.push({
          seq: seq++,
          time,
          type: 'turn/start',
          data: { turn: currentTurn },
        })
        // 2. 封装为规范 user/message，并标记进入模型可见 Surface
        events.push({
          seq: seq++,
          time,
          type: 'user/message',
          data: {
            turn: currentTurn,
            step: 1,
            message: {
              role: 'user',
              id: `migrated_u_${seq}`,
              source: 'user',
              content: [{ type: 'text', text: rec.text }],
            },
          },
          surfaceOp: { op: 'append' },
        })
      } else if (rec.role === 'assistant') {
        // 若老记录以 assistant 开头（没有前驱 user），兜底归入第 1 轮
        if (currentTurn === 0) currentTurn = 1
        events.push({
          seq: seq++,
          time,
          type: 'assistant/message',
          data: {
            turn: currentTurn,
            step: 1,
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: rec.text }],
            },
          },
          surfaceOp: { op: 'append' },
        })
        // 助手回复完成后补齐 turn/end，保持轮次括号闭合
        events.push({
          seq: seq++,
          time,
          type: 'turn/end',
          data: { turn: currentTurn, reason: 'completed' },
        })
      } else if (rec.role === 'system') {
        // 系统消息归属到至少第 1 轮，同时进入 Surface
        events.push({
          seq: seq++,
          time,
          type: 'system/message',
          data: {
            turn: Math.max(1, currentTurn),
            step: 1,
            message: {
              role: 'system',
              content: [{ type: 'text', text: rec.text }],
            },
          },
          surfaceOp: { op: 'append' },
        })
      } else {
        // 旧版 role: "tool" 缺少 toolCallId，若硬塞进 tool/result 会导致 LLM API 校验失败；
        // 因此安全降级为 context 来源的文本消息，既保留历史信息又显式记账告警
        warnings.push(`第 ${i + 1} 行 role="${rec.role}" 缺少 toolCallId，已作为 context 文本安全降级保留`)
        events.push({
          seq: seq++,
          time,
          type: 'user/message',
          data: {
            turn: Math.max(1, currentTurn),
            step: 1,
            message: {
              role: 'user',
              id: `migrated_tool_${seq}`,
              source: 'context',
              content: [{ type: 'text', text: `[迁移工具输出] ${rec.text}` }],
            },
          },
          surfaceOp: { op: 'append' },
        })
      }
      continue
    }

    // 情况 B：老格式已有 type/data，但缺少 seq 或 surfaceOp
    if (rec.type && rec.data) {
      const evType = rec.type as SessionEventType
      const ev: SessionEvent = {
        seq: seq++,
        time,
        type: evType,
        data: rec.data as SessionEvent['data'],
        // 仅对允许进入 Surface 的消息事件自动补齐 op: 'append'，非消息事件保持缺省
        ...(isSurfaceEligible(evType) ? { surfaceOp: { op: 'append' as const } } : {}),
      }
      events.push(ev)
      continue
    }

    // 情况 C：既不是 { role, text } 也不是 { type, data }，记录行号告警并跳过
    warnings.push(`第 ${i + 1} 行无法识别为合法 v0 记录，已跳过`)
  }

  // 在迁移结果末尾写入生命周期界碑，清晰分隔旧版迁移历史与未来新写入
  events.push({
    seq: seq++,
    time: Date.now(),
    type: 'session/end-seed',
    data: {},
  })

  return { events, warnings }
}

/**
 * 读取磁盘上的 v0 文件（`<sessionId>.jsonl`），排他生成新版 `<sessionId>.v1.jsonl`（绝不修改源文件！）。
 *
 * @param sourceFilePath 源 v0 会话文件路径
 * @param sessionId 目标会话 ID（清洗非法字符后作为 `.v1.jsonl` 文件名前缀）
 * @param meta 可选的附加会话元数据，写入新文件 `_header`
 * @returns 迁移报告，包含新旧路径、迁移事件数与全部告警
 */
export function migrateV0FileToV1(
  sourceFilePath: string,
  sessionId: string,
  meta: SessionMeta = {},
): MigrationReport {
  // 1. 解析并校验源 v0 文件存在
  const sourcePath = path.resolve(sourceFilePath)
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`找不到源 v0 会话文件: ${sourcePath}`)
  }

  // 2. 按行读取（兼容 Windows \r\n 与 Unix \n），过滤空行
  const rawLines = fs
    .readFileSync(sourcePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)

  // 3. 完整解码所有旧记录；若任一行 JSON 损坏，立即带行号报错中止，不产出半成品 v1 文件
  const records: LegacyV0Record[] = rawLines.map((line, idx) => {
    try {
      return JSON.parse(line) as LegacyV0Record
    } catch (err) {
      throw new Error(`源 v0 文件第 ${idx + 1} 行 JSON 损坏: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

  // 4. 在内存中通过纯函数完成 v0 -> v1 转换
  const { events, warnings } = migrateV0RecordsToV1Events(records)

  // 5. 清洗会话 ID 并拼装同目录下的新 generation 文件路径（<safeId>.v1.jsonl）
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const targetPath = path.join(path.dirname(sourcePath), `${safeId}.v1.jsonl`)

  // 6. 构造包含版本标识与来源追溯字段的 `_header` 首行及完整 JSONL 载荷
  const headerLine = JSON.stringify({ _header: true, formatVersion: 1, id: sessionId, meta, migratedFrom: path.basename(sourcePath) })
  const payload = [headerLine, ...events.map((e) => JSON.stringify(e))].join('\n') + '\n'

  // 7. 使用操作系统级排他创建标志 flag: 'wx'：
  //    如果目标 v1 文件已存在，底层会原子地抛出 EEXIST，绝不静默覆盖既有发布！
  fs.writeFileSync(targetPath, payload, { encoding: 'utf8', flag: 'wx' })

  return {
    sourcePath,
    targetPath,
    sessionId,
    sourceVersion: 0,
    targetVersion: 1,
    migratedEventCount: events.length,
    warnings,
  }
}
```

<!-- END FULL-SOURCE:stage2-ex3-mig -->

---

## 8. 拓展实验与下一步

1. **JSONL vs SQLite（WAL 模式）怎么选？**
   - **JSONL**：零原生依赖、人类可直接读、`tail`/`grep` 排障方便，适合单机 CLI 和轻量 Agent。
   - **SQLite**：支持 B-Tree 索引、FTS5 全文检索以及 Fork 共享前缀表，适合大规模会话与高并发检索。
2. **动手挑战**：在 `stages/stage-02-session-log/capstone/format-migration.ts` 旁补一个 `v1 → v2` 迁移函数（例如为每条 `user/message` 增加规范化 `charCount` 字段），体会相邻迁移链如何串联。
3. **下一讲**：[2.4 平行宇宙：会话分叉（Fork）、`session/end-seed` 界碑与跨会话检索](/stages/stage-02/04-session-fork-and-search)。
