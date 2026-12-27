# 06 开放协议、Cron/Webhook、Postmortem 0003 与 Typert 网关

完成微内核、会话存储、LLM 网关、受保护工具与 OS 沙箱后，Agent 的“单体内核”已经稳固。但真正能融入团队日常研发流的产品，还必须能向外连接生态协议、在后台按计划自动值守，并向 Web、CLI 与 Electron 桌面端提供类型安全、低延迟且不泄漏内存的实时通信层。

`@my-dsh/protocols` 把这些边界能力收拢在一起：在生态扩展侧，它支持**渐进式 Skills 加载**、**MCP（Model Context Protocol）HTTP/SSE**、基于 **`WeakMap` 的 Stateful PTC（Programmatic Tool Calling）** 以及 **ACP（Agent Client Protocol）NDJSON**；在自动化与浏览器侧，它提供带 **Postmortem 0003 循环守卫**的浏览器控制、**Vixie Cron 调度器**与 **HMAC 验签 Webhook**；在前端通信与 UI 扩展侧，它实现了 **`TypertGateway`**、遵循驱逐铁律的 **`SessionReference`**、**`SessionReadState`** 与 **`SlotRegistry`**。

---

## 渐进式 Skills、MCP HTTP/SSE 与 `WeakMap` Stateful PTC

把几十个专业领域指令和几百个外部工具的完整 Schema 一次性塞进系统提示词，会同时带来两个严重问题：上下文窗口被无关描述吞噬、模型在过多相似工具之间的选择准确率骤降。`@my-dsh/protocols` 用三条互补的协议机制解决这个问题：

1. **渐进式 Skills（Progressive Disclosure）**：启动时只扫描并注入每个 Skill 的轻量元数据（`name`、`description` 与触发条件，通常每个不到 50 token）。只有当当前任务确实匹配某个 Skill 时，模型或路由层才按需读取其完整 `SKILL.md` 正文与附带脚本，把常驻前缀开销压缩了一个数量级。
2. **MCP HTTP/SSE 客户端**：通过标准化的 Model Context Protocol 对接外部工具服务器（支持 Streamable HTTP 与 SSE 长连接传输）。客户端负责完成 `initialize` 能力协商、工具列表发现与命名空间防冲突映射（例如 `mcp__github__create_issue`），并把外部调用同样接入第 4 章的六步受保护工具管道——**外部 MCP 工具绝不拥有绕过本地安全守卫的特权**。
3. **`WeakMap` Stateful PTC（程序化工具调用）**：当模型需要在一个循环里批量检查 50 个文件或做复杂数据过滤时，传统的一问一答式 ReAct 需要来回往返 50 次 LLM 推理。Stateful PTC 允许模型提交一段受限脚本，通过运行时注入的桥接对象批量调用已授权工具并只在脚本结束后返回最终汇总结果。为了防止脚本宿主对象持有跨会话状态或引发内存泄漏，运行时使用 **`WeakMap<SessionContext, PtcState>`** 绑定每会话的可变执行状态——只要会话对象被销毁并失去外部引用，对应的 PTC 临时状态就会随垃圾回收（GC）自动释放，不需要脆弱的全局手动清理表。

![开放协议生态：渐进式 Skills、MCP HTTP/SSE、WeakMap PTC 与 ACP NDJSON](/images/v6-protocols-mcp-acp-ptc.svg)

---

## ACP NDJSON 与 Postmortem 0003 浏览器循环守卫

为了让第三方编辑器、IDE 插件或 CI 流水线能够以稳定协议驱动本地 Agent，`@my-dsh/protocols` 实现了 **ACP（Agent Client Protocol）** 的 NDJSON（Newline-Delimited JSON，每行一条完整 JSON-RPC 消息）传输层。相比把状态输出混杂在人类可读的 ANSI 终端文本里，NDJSON 严格区分了结构化事件帧与标准错误诊断流，每一条请求都带有唯一 `id`、支持双向流式进度推送与显式取消信号（`$/cancelRequest`）。

在涉及真实浏览器自动化操作的场景中，工程团队曾遭遇过一起非常典型的失控故障——**Postmortem 0003**。

**发生了什么？** 在一次自动排查登录态跳转的浏览器任务中，目标站点因为缺少有效 Cookie，在点击提交后反复将页面重定向回同一张空白登录页。由于浏览器代理工具每次返回的 DOM 快照只有时间戳或随机 nonce 不同，模型没有意识到自己已经陷入了死循环，于是机械地重复了“点击登录 -> 截图 -> 发现还在登录页 -> 再点击登录”整整 40 多次，直到耗尽整轮预算。

**根因：** 浏览器动作循环缺少对**状态进展停滞（No-Progress Loop）**的客观检测。仅仅比较整段 HTML 字符串或截图哈希太容易被动态时间戳欺骗；仅仅限制总步数（比如 100 步）又会白白浪费前几十步的时间和成本。

**修复方案（Browser Loop Guard）：** 守卫层对每一步执行后的页面提取**规范化状态指纹（Normalized State Fingerprint）**——结合 `origin + pathname + hash` 与去除动态 nonce/时间戳后的关键交互节点结构哈希，并维护滑动窗口内的 `(actionSignature, stateFingerprint)` 计数：

```ts
export interface BrowserStepSignature {
  action: string
  targetSelector: string
  normalizedUrl: string
  domHash: string
}

export class BrowserLoopGuard {
  private readonly history: BrowserStepSignature[] = []

  constructor(
    private readonly maxExactRepeats = 3,
    private readonly maxSameStateStall = 5,
  ) {}

  record(step: BrowserStepSignature): { blocked: boolean; reason?: string } {
    this.history.push(step)
    const exactCount = this.history.filter(
      (h) =>
        h.action === step.action &&
        h.targetSelector === step.targetSelector &&
        h.normalizedUrl === step.normalizedUrl &&
        h.domHash === step.domHash,
    ).length

    if (exactCount >= this.maxExactRepeats) {
      return {
        blocked: true,
        reason: `Loop guard tripped: identical action "${step.action}" repeated ${exactCount} times on unchanged state`,
      }
    }

    const recent = this.history.slice(-this.maxSameStateStall)
    if (
      recent.length === this.maxSameStateStall &&
      recent.every((h) => h.normalizedUrl === step.normalizedUrl && h.domHash === step.domHash)
    ) {
      return {
        blocked: true,
        reason: `Loop guard tripped: page state stalled for ${this.maxSameStateStall} consecutive actions`,
      }
    }

    return { blocked: false }
  }
}
```

一旦触发熔断，守卫立即中止盲目重试，向模型明确说明“页面在连续多次操作后没有发生状态推进”，引导模型改用诊断路径或主动请求用户介入。

---

## Vixie Cron 调度器与 HMAC 验签 Webhook

Agent 不必永远被动等待人在键盘前敲回车。`@my-dsh/protocols` 内建了两类后台触发入口，分别对应“按时间触发”和“按外部事件触发”：

- **Vixie Cron 调度器**：解析标准五段 Cron 表达式（分、时、日、月、周），支持时区锚定、重叠运行抑制（上一次任务未结束时默认跳过本次，避免雪崩堆积）以及可控抖动（jitter）。所有定时任务触发时都会创建独立的作用域与只读/受限权限预设，杜绝后台无人值守任务越权执行高危操作。
- **HMAC-SHA256 验签 Webhook**：用于接收 GitHub、GitLab、监控告警或 CI 回调事件。入口中间件必须同时执行三道防线：(1) 使用**原始未解析请求体字节（raw body）**计算 HMAC-SHA256 摘要；(2) 用 `crypto.timingSafeEqual` 做**常量时间比较**，避免时序侧信道攻击；(3) 校验请求头中的时间戳防重放窗口（例如偏差超过 5 分钟直接拒绝），并将 `deliveryId` 写入短周期幂等去重表。

```ts
import crypto from 'node:crypto'

export function verifyWebhookSignature(
  rawBody: Buffer,
  secret: string,
  signatureHeader: string,
  timestampSec: number,
  nowSec = Math.floor(Date.now() / 1000),
  maxSkewSec = 300,
): boolean {
  if (Math.abs(nowSec - timestampSec) > maxSkewSec) {
    return false
  }
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.`)
    .update(rawBody)
    .digest('hex')
  const expected = Buffer.from(`sha256=${expectedHex}`, 'utf8')
  const actual = Buffer.from(signatureHeader, 'utf8')
  if (expected.length !== actual.length) {
    return false
  }
  return crypto.timingSafeEqual(expected, actual)
}
```

---

## `TypertGateway`、`SessionReference` 驱逐铁律、`SessionReadState` 与 `SlotRegistry`

在系统的最外层，Web 前端、Electron 桌面壳与多窗口客户端需要同时订阅成百上千条历史会话中的活跃状态。`@my-dsh/protocols` 通过四个原语维持前后端通信的秩序与内存安全：

![TypertGateway、SessionReference 驱逐铁律、Cron/Webhook 与 SlotRegistry](/images/v6-typert-cron-slots.svg)

1. **`TypertGateway`（类型安全实时网关）**：把服务端方法调用（RPC）与单向事件推送（Stream/Subscription）收敛在统一的协议信封之上，共享同一份 TypeScript Schema 定义。网关负责校验入参、按会话路由背压（backpressure）控制，并在客户端断线重连后支持从 `lastAckedSeq` 精确补推漏掉的事件。
2. **`SessionReference` 引用计数与驱逐铁律**：服务端绝不能把所有曾经打开过的会话永久常驻在内存里。每个在线视图（某个 Web 标签页、一个运行中的后台 Job、一个活跃的 RPC 订阅）在访问会话时必须先 `acquire()` 一枚 `SessionReference`，离开时 `release()`。**驱逐铁律（Eviction Law）**规定：**只有当 `refCount === 0`、不存在运行中的 Turn/Job、且超过空闲宽限期（TTL）时，缓存管理器才允许将该会话从内存中刷盘驱逐**。任何活跃引用都会硬性钉住（pin）会话对象，杜绝“正在流式输出时被 LRU 缓存误杀”的灾难。
3. **`SessionReadState`（已读游标同步）**：跨端同步每个用户的 `lastReadSeq`。当后台任务完成了新的一步而用户的某个标签页停留在旧位置时，UI 可以精准计算未读徽标与“跳转到最新消息”提示，而不需要把未读状态污染进不可变的会话事件日志本身。
4. **`SlotRegistry`（受控 UI 插槽注册表）**：桌面端与 Web 端通过具名插槽（如 `sidebar.footer`、`composer.toolbar`、`message.actions`、`panel.right`）暴露扩展点。插件向 `SlotRegistry` 注册自己的渲染描述符、显示顺序（`order`）与上下文谓词（`when`），卸载时随 `Scope` 自动撤除，让不同功能模块在不互相修改宿主组件源码的前提下完成界面拼装。

---

## 动手练习

1. **验证 Postmortem 0003 循环守卫**：使用本章的 `BrowserLoopGuard`，连续喂入 3 次相同的 `{ action: 'click', targetSelector: '#submit', normalizedUrl: 'https://example.com/login', domHash: 'abc123' }`，断言第 3 次返回 `blocked: true`；再构造一个“点击按钮 -> 聚焦输入框 -> 滚动页面”不同动作但 `domHash` 连续 5 次未变的序列，断言第 5 次触发停滞熔断。
2. **测试 HMAC Webhook 验签边界**：使用 `verifyWebhookSignature` 依次测试：(a) 正常请求返回 `true`；(b) `rawBody` 改动 1 个空格返回 `false`；(c) `timestampSec` 落后当前时间 600 秒返回 `false`；(d) 签名长度不一致时安全返回 `false` 而非抛出 `RangeError`。
3. **实现 `SessionReference` 驱逐模拟**：编写一个带 `acquire` / `release` / `evictIdle(now)` 的小型引用管理器，验证：即使会话空闲时间已超过 TTL，只要 `refCount > 0` 或 `hasActiveTurn === true`，它就绝不会被驱逐；一旦两者归零且超期，则被正确移除。
4. **思考题**：为什么 `SessionReadState` 的 `lastReadSeq` 应该存储在独立的用户视图状态表里，而不是作为事件追加进会话的只追加日志中？在多设备或多人协作审查同一条只读会话时，这种分离能避免什么问题？
