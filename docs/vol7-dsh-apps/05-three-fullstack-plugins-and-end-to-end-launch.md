# 05 三个全栈插件实战与端到端收官：把自研模型接入 `my-dsh`

走到这里，你已经完成了从零基础语言与工具链、PyTorch 预训练 / 后训练 / 强化学习（`llm-from-scratch/`），到微内核与三端应用（`my-dsh/`）的完整旅程。检验一个 Agent 平台是不是真微内核，最诚实的标准只有一个：**在不修改任何一行内核代码（zero kernel edit）的前提下，仅靠插件机制能把真实业务能力做得多完整**。

本章通过三个定位各异的全栈插件——**`code-review-plugin`**、**`settings-migration-plugin`** 和 **`local-pytorch-adapter-plugin`**——验证“零内核修改”的扩展能力，随后把整本书最大的闭环合拢：将你在卷三至卷五里亲手训练出来的 PyTorch 模型，通过 `local-pytorch-adapter-plugin` 接入 `my-dsh` 的 CLI、Web Studio 与 Electron 桌面端，最后给出一段冷静、务实的后续工程演进路线。

---

## 零内核修改的三插件总览

这三个插件刻意横跨了系统的三条不同扩展面：工作流与 UI 插槽、配置与存储版本演进、以及底层 LLM 推理适配器。它们全部遵循 **Postmortem 0001** 的命名空间导出约定（只导出 `name`、`inject`、`apply`，绝不混用 `export default apply`），并通过 `ctx.get()` 访问可选服务。

![三个全栈生产插件在零内核修改前提下挂载的扩展点全景](/images/v7-three-fullstack-plugins.svg)

| 插件名称 | 依赖注入（`inject`） | 主要扩展点 | 解决的真实工程问题 |
| --- | --- | --- | --- |
| `code-review-plugin` | `['sessions', 'tools']`（可选 `slots`） | 注册只读评审工具、拦截提交事件、挂载 Web 右侧边栏插槽 | 在不赋予写权限的前提下，对 Git diff 生成结构化风险清单并在 `ui-chat` / 侧边栏展示 |
| `settings-migration-plugin` | `['config']`（可选 `settings`） | 读取旧版配置键、执行纯函数幂等迁移、写入迁移日志并支持干跑（dry-run） | 平滑升级历史上重命名或结构变化的配置项，避免用户升级版本后直接启动失败 |
| `local-pytorch-adapter-plugin` | `['llm']` | 向 `LlmGateway` 注册本地 PyTorch/HTTP 推理适配器与模型定价元数据 | 把 `llm-from-scratch/` 训练并导出的本地权重直接接入 CLI/Web/Desktop 全端 |

---

## 插件一：`code-review-plugin`（只读评审与 `ui-slots` 联动）

代码评审是最适合 Agent 切入、同时最需要严格限制副作用的场景。`code-review-plugin` 只注册只读分析工具，绝不申请写文件或执行任意 shell 命令的权限。它的核心流水线分为三步：

1. **采集有界变更上下文**：读取目标 commit range 或工作区 diff，按单文件大小和总行数截断，把二进制文件、lockfile 与自动生成产物过滤在提示词之外。
2. **结构化风险分类**：要求输出固定的 JSON 列表，每条发现携带 `severity`（`info` / `warning` / `error`）、`filePath`、`lineNo`、`ruleId` 与可操作建议；通过 schema 校验后再进入展示层，防止模型输出散文导致侧边栏渲染崩塌。
3. **跨端呈现**：在 CLI 中输出简洁的等宽表格，在 Web Studio 中通过 `SlotRegistry` 挂载到 `sidebar.tabs` 插槽，点击某条发现即可跳转回对应会话消息或事件序号。

```ts
export interface ReviewFinding {
  readonly severity: 'info' | 'warning' | 'error'
  readonly filePath: string
  readonly lineNo: number
  readonly ruleId: string
  readonly message: string
}

export function sortFindingsBySeverity(
  findings: readonly ReviewFinding[],
): readonly ReviewFinding[] {
  const rank: Readonly<Record<ReviewFinding['severity'], number>> = {
    error: 0,
    warning: 1,
    info: 2,
  }
  return [...findings].sort(
    (a, b) =>
      rank[a.severity] - rank[b.severity] ||
      a.filePath.localeCompare(b.filePath) ||
      a.lineNo - b.lineNo,
  )
}
```

这个插件之所以不需要改一行内核代码，是因为它只消费了微内核早已暴露的三个正交原语：受限工具注册、`Session` 只读事件读取与 `ui-slots` 插槽渲染。

---

## 插件二：`settings-migration-plugin`（幂等配置迁移与干跑审计）

随着系统迭代，配置项命名和嵌套结构几乎必然发生变化——比如把早期扁平的 `model_name` 迁入 `llm.defaultModel`，或者把字符串型的 `sandbox: 'strict'` 升级为对象结构 `{ mode: 'strict', allowNetwork: false }`。如果把这些历史包袱全部硬编码在 `@my-dsh/core` 的解析器里，内核代码会越积越臃肿。

`settings-migration-plugin` 把兼容逻辑完全收拢到插件内部，并强制要求每一条迁移函数满足两个工程性质：**幂等性（idempotent）**与**可干跑（dry-run）**。

- 幂等性保证同一份配置重复执行迁移两次、十次，结果完全相同，不会重复追加数组元素或覆盖用户后续手动修改的新值；
- 干跑模式只输出变更预览（`from -> to` 的结构化 diff）而不落盘写入，方便运维人员在批量升级团队工作区前先做审计；
- 所有未知字段一律原样保留（preserve unknown keys），避免升级时悄悄吞掉其他插件的自定义配置。

```ts
export interface MigrationChange {
  readonly path: string
  readonly oldValue: unknown
  readonly newValue: unknown
}

export interface MigrationReport {
  readonly migrated: Record<string, unknown>
  readonly changes: readonly MigrationChange[]
}

export function migrateLegacySettings(raw: Readonly<Record<string, unknown>>): MigrationReport {
  const migrated: Record<string, unknown> = { ...raw }
  const changes: MigrationChange[] = []

  if (typeof migrated.model_name === 'string') {
    const llmSection =
      migrated.llm && typeof migrated.llm === 'object'
        ? { ...(migrated.llm as Record<string, unknown>) }
        : {}
    if (llmSection.defaultModel === undefined) {
      llmSection.defaultModel = migrated.model_name
      changes.push({
        path: 'llm.defaultModel',
        oldValue: undefined,
        newValue: migrated.model_name,
      })
    }
    migrated.llm = llmSection
    delete migrated.model_name
    changes.push({
      path: 'model_name',
      oldValue: raw.model_name,
      newValue: undefined,
    })
  }

  return { migrated, changes }
}
```

注意这段实现里的一个细节：只有在 `llmSection.defaultModel === undefined` 时才会把旧字段填入新位置。也就是说，如果用户的配置里已经同时存在新旧两个键，插件会尊重用户显式配置的新值，仅清理废弃的旧键——这种保守策略能避免无数起“升级后把我刚改的配置覆盖回旧值”的事故。

---

## 插件三：`local-pytorch-adapter-plugin`（打通 `llm-from-scratch/` 与 `my-dsh`）

这是整本书最关键的桥接点。在卷三到卷五里，你在 `llm-from-scratch/src/llm_scratch/` 下亲手实现了：

- `bpe.py`：字节对编码分词器；
- `model.py`：包含 RMSNorm、RoPE、GQA 与 SwiGLU 的现代 Decoder-only Transformer；
- `pretrain.py`：预训练循环、余弦学习率调度与检查点保存；
- `sft.py` / `lora.py` / `alignment.py`：指令微调、低秩适配与偏好对齐；
- `rl_vr.py` / `distill_and_agentic_rl.py`：可验证奖励强化学习与蒸馏；
- `inference.py`：带 KV Cache 与采样温度控制的自回归推理。

现在，`local-pytorch-adapter-plugin` 不修改 `@my-dsh/llm` 或 `ToolPipeline` 的任何一行代码，而是通过向 `LlmGateway` 注册一个兼容 `OpenAICompatibleAdapter` 契约的本地适配器，把运行在 `http://127.0.0.1:<port>/v1/chat/completions`（或本地轻量子进程桥接）上的 PyTorch 推理服务接入整套 Harness。

![从 llm-from-scratch PyTorch 训练到 my-dsh 全端运行的端到端总闭环](/images/v7-end-to-end-grand-loop.svg)

整条端到端数据流可以清晰地追到每一个边界：

1. **输入组装**：你在 CLI（`--tui`）、Web Studio（`ui-chat`）或 Electron 桌面端里敲下一句指令；
2. **上下文与工具声明**：`Session` 投影出合法的 `ModelMessage[]`，`ToolPipeline` 附带当前允许的只读/受保护工具 schema；
3. **网关路由与容错**：`LlmGateway` 根据 `--patch` 指定的模型名（例如 `local-scratch-qwen`）选中 `local-pytorch-adapter-plugin` 注册的适配器，依然保留统一的重试退避、熔断器、流式组装与 `TokenMeter` 计数；
4. **本地 PyTorch 推理**：本地服务用你在 `bpe.py` 中训练的词表编码输入，经过 `model.py` 的 KV Cache 前向计算与 `inference.py` 采样，按 SSE 流式返回 token delta 或结构化工具调用；
5. **受保护执行与持久化**：工具调用经过六步受保护管道与 OS 沙箱执行，结果追加进只追加 JSONL `Session`，再实时同步回 TUI、Web `ui-trajectory` 和桌面端窗口。

下面这段代码展示了插件侧如何构造一条指向本地 PyTorch 服务的请求体，并把模型能力边界显式声明出来（例如小参数教学模型往往上下文窗口较短，需要严格限制 `max_tokens` 与提示词长度）：

```ts
export interface LocalPyTorchConfig {
  readonly baseUrl: string
  readonly modelId: string
  readonly maxContextTokens: number
  readonly temperature: number
}

export interface LocalCompletionRequest {
  readonly model: string
  readonly messages: readonly { readonly role: string; readonly content: string }[]
  readonly max_tokens: number
  readonly temperature: number
  readonly stream: boolean
}

export function buildLocalPyTorchPayload(
  cfg: LocalPyTorchConfig,
  messages: readonly { readonly role: string; readonly content: string }[],
  requestedMaxTokens: number,
): LocalCompletionRequest {
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(cfg.baseUrl)) {
    throw new Error('local-pytorch-adapter-plugin only permits loopback HTTP endpoints by default')
  }
  const safeMaxTokens = Math.min(Math.max(1, requestedMaxTokens), Math.floor(cfg.maxContextTokens / 2))
  return {
    model: cfg.modelId,
    messages,
    max_tokens: safeMaxTokens,
    temperature: Math.min(Math.max(0, cfg.temperature), 2),
    stream: true,
  }
}
```

这里有两个非常务实的工程提醒：第一，教学规模的自研小模型在遵循复杂多工具 JSON Schema 时的稳定性远低于商用大模型，因此在通过 `dsh --profile dev --patch local-pytorch.yaml` 联调时，建议从**纯问答或单工具只读调用**开始验证，再逐步放开多步规划；第二，`buildLocalPyTorchPayload` 默认只允许绑定环回地址（`127.0.0.1` 或 `localhost`），如果要连接局域网 GPU 工作站，应当通过显式的安全配置项放行并加上鉴权令牌。

---

## 工程演进的下一步：冷静看待“从零手搓”与真实生产

合上全书的最后几页，值得冷静地盘点一下你现在真正掌握的东西，以及接下来最值得投入精力的方向：

1. **先做可观测、再做复杂编排**：无论你是继续扩展 `my-dsh` 还是在团队里引入新的 Agent 框架，优先投入的永远是结构化会话日志、确定性 `EvalHarness` 回归测试、清晰的权限边界和可读的轨迹视图（`ui-trajectory`）。多智能体协作、花哨的提示词技巧和自动化编排，只有建立在可观测且可回滚的底座之上才不会变成难以调试的黑盒。
2. **用真实入口和真实负载检验每一个假设**：四起官方复盘（0001–0004）反复印证了同一个道理——单元测试只能护住局部逻辑，真正的工程可靠性来自无密钥子进程 E2E、真实构建产物验证、以及会因语义不可能结果（如 `UNKNOWN_TOOL`）而明确失败的门禁。
3. **沿着两条纵深继续生长**：如果你偏爱模型与算法层，可以把 `llm-from-scratch/` 中的 GQA、RoPE、SFT 与 GRPO 推进到更大规模的数据混合、FlashAttention/Triton 核优化与长上下文评测；如果你偏爱系统与产品层，可以深入打磨 `my-dsh/` 的 OS 沙箱隔离、MCP 生态工具、Web/Desktop 性能剖析以及插件安全审计。

---

## 小结

通过 `code-review-plugin`、`settings-migration-plugin` 和 `local-pytorch-adapter-plugin` 三个各具代表性的全栈插件，我们验证了 `my-dsh` 的核心设计承诺：当微内核、会话存储、LLM 网关、工具管道、协议层与前端插槽边界足够清晰时，新的评审工作流、配置演进逻辑乃至你自己训练的 PyTorch 模型，都可以在不碰一行内核源码的前提下稳定生长。

---

## 动手练习

1. **验证 `code-review-plugin` 排序稳定性**：用 `sortFindingsBySeverity` 对一组包含 `info`、`error`、`warning` 且同级别存在多文件的发现数组排序，确认输出顺序严格按 `error -> warning -> info`、同级别按 `filePath` 和 `lineNo` 递增。
2. **证明 `settings-migration-plugin` 的幂等性**：对 `{ model_name: 'demo-model', theme: 'dark' }` 连续执行两次 `migrateLegacySettings`（将第一次输出的 `migrated` 作为第二次输入），断言第二次返回的 `changes` 数组长度为 `0`，且 `theme: 'dark'` 原样保留。
3. **测试 `local-pytorch-adapter-plugin` 边界守卫**：分别向 `buildLocalPyTorchPayload` 传入 `baseUrl: 'http://127.0.0.1:8000'` 与 `baseUrl: 'http://example.com:8000'`，确认前者正确钳制 `max_tokens` 并返回 `stream: true`，后者主动抛出环回地址限制错误。
4. **设计你的第四个零内核修改插件**：结合你日常最常重复的一项研发任务（如日志摘要、依赖漏洞检查、文档断链扫描），写出一份一页纸插件设计草案，明确它的 `name`、`inject`、所需最小权限级别、失败语义以及一条无需 API key 的确定性回归测试。
