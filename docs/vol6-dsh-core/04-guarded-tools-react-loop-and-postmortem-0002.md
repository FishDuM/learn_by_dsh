# 04 受保护工具管道、ReAct 循环与 Postmortem 0002

大语言模型本身只能输出文本；真正让它具备读写代码库、运行测试、查询数据库与操作终端能力的，是工具调用系统。但恰恰也是这一层，最容易让一个演示原型变成生产事故的温床：一次误判的正则白名单可能放过危险命令，一条 2 MB 的编译错误日志可能瞬间撑爆上下文窗口，一个没先读就盲改的 `edit_file` 会悄无声息地覆盖用户刚修改的未提交代码，而每轮都在变动的系统提示词又会让 KV-Cache 命中率跌到接近于零。

`@my-dsh/tools` 把这些容易失控的环节收拢进一套严格的工程秩序：**六步受保护工具管道**、**单调安全守卫（含 Postmortem 0002 复盘）**、`PermissionPresets`、并发/独占调度池、输出溢出落盘（Spill）、Read-Before-Edit 守卫、魔数校验的 `AttachmentStore`、KV 对齐的提示词装配、Inbox 消息队列，以及围绕 Turn/Step 的 ReAct 循环与 `PlanMode` / `Todo` / `UserQuestions` 协作原语。

---

## 六步受保护工具管道与单调安全守卫

在 `@my-dsh/tools` 中，模型发出的任何一次 `tool_call` 都不能直接调用底层执行函数，而必须按固定顺序穿过六道闸门：

1. **Schema 校验与参数归一化**：按工具声明的 JSON Schema / Zod 规则严格校验字段类型、必填项与边界，把相对路径规范化为工作区内绝对路径，拒绝未声明的多余字段。
2. **前置钩子与单调安全守卫（Security Guard）**：依次运行权限预设检查、路径越界检查与用户自定义拦截规则。核心原则是**单调收敛（Monotonicity）**——任何下游钩子或工具插件只能把权限收得更紧（`allow -> ask -> deny`），绝不允许把上游已经判定的 `deny` 或 `ask` 放宽为 `allow`。
3. **Read-Before-Edit 与冲突前置检查**：对写/改文件类工具校验目标文件当前版本哈希是否与本会话最近一次读取记录一致，防止盲写或覆盖外部修改。
4. **并发/独占调度池（Execution Pool）**：按工具的副作用标签分发到并行读池或独占写池，避免多个写操作在同一个工作区互相踩脚。
5. **沙箱执行与超时控制**：在带 `AbortSignal` 与超时保护的隔离环境中执行真实逻辑，支持用户中途随时中断。
6. **输出清洗、Spill 溢出与后置钩子**：对超大文本执行截断与磁盘落盘，保留头部/尾部关键上下文与完整文件路径引用，再生成规范化的 `tool_result` 消息回灌给模型。

![受保护工具六步管道与 Postmortem 0002 单调安全守卫](/images/v6-tool-pipeline-pm0002.svg)

---

## Postmortem 0002：安全判决被下游钩子静默覆盖

在早期版本里，工具拦截器直接复用了事件总线的 `waterfall` 模式：每个守卫函数接收当前的 `{ decision: 'allow' | 'ask' | 'deny', reason?: string }`，并返回新的判决对象。这套设计看起来非常灵活，直到一次常规的插件接入暴露出了严重的安全漏洞（**Postmortem 0002**）。

**发生了什么？** 某个“自动格式化/快捷放行”插件为了方便测试，在 `tool.beforeCall` 钩子里对路径位于 `src/` 下的所有 `edit_file` 请求统一返回了 `{ decision: 'allow' }`。然而在此之前，用户刚刚通过 `PermissionPresets` 的严格模式把某个敏感目录 `src/auth/keys.ts` 显式标记为 `deny`（禁止模型修改）。由于 `waterfall` 把下游钩子的返回值直接替换了上游的判决，上游的 `deny` 就这样被下游的一句 `return { decision: 'allow' }` **静默覆盖**了，模型在毫无确认弹窗的情况下直接改写了敏感文件。

**根因与数学不变量：** 权限决策不是普通的数据变换，而是一个带有偏序关系的**格（Lattice）**。我们把三种判决严格定义为全序强度值：

```text
rank('allow') = 0  <  rank('ask') = 1  <  rank('deny') = 2
```

对于任意一组安全守卫 $g_1, g_2, \dots, g_k$，最终合成判决必须满足**单调不降（Join / max）不变量**：

$$D_{\text{final}} = \max_{i=1}^{k} D(g_i)$$

只要有任何一个守卫给出 `deny`，最终结果就必定是 `deny`；即使没有 `deny`，只要有任何一个守卫给出 `ask`，下游也绝无可能把它降回 `allow`。

```ts
export type PermissionDecision = 'allow' | 'ask' | 'deny'

const DECISION_RANK: Record<PermissionDecision, number> = {
  allow: 0,
  ask: 1,
  deny: 2,
}

export interface GuardVerdict {
  decision: PermissionDecision
  reason?: string
  source: string
}

export function combineGuardVerdicts(verdicts: readonly GuardVerdict[]): GuardVerdict {
  let strictest: GuardVerdict = { decision: 'allow', source: 'default' }
  for (const v of verdicts) {
    if (DECISION_RANK[v.decision] > DECISION_RANK[strictest.decision]) {
      strictest = v
    }
  }
  return strictest
}

export function evaluateGuards(
  guards: ReadonlyArray<(input: unknown) => GuardVerdict | undefined>,
  input: unknown,
): GuardVerdict {
  const collected: GuardVerdict[] = []
  for (const guard of guards) {
    const verdict = guard(input)
    if (!verdict) continue
    collected.push(verdict)
    // 短路优化：已经是最高强度 deny，无需继续执行后续守卫
    if (verdict.decision === 'deny') {
      return verdict
    }
  }
  return combineGuardVerdicts(collected)
}
```

修复 Postmortem 0002 后，`PermissionPresets`（如 `readonly`、`workspace-write`、`strict`、`bypass-non-critical`）也被统一编译为这组单调守卫链上的第一层输入。从此，没有任何第三方插件能靠“忘记透传上游结果”或“无条件返回 `allow`”击穿用户设定的安全边界。

---

## 并发/独占池、Spill 溢出、Read-Before-Edit 与 `AttachmentStore`

工具层真正决定日常编程体验好坏的，往往是四个看似细小却极其关键的工程机制：

- **并行读池与独占写池**：当模型在一轮内同时发出 4 个 `read_file` 和 1 个 `grep` 时，它们都是纯只读操作，调度池会按并发上限（例如 6 路）并行执行，把总耗时从串行累加压到最慢那一次；一旦批次里出现 `edit_file`、`write_file` 或 `bash` 等带副作用工具，调度器将其排入独占屏障（Exclusive Barrier），确保同一时刻工作区内不存在写写并发或读写竞态。
- **Spill（超大输出溢出落盘）**：一次全量测试或 `grep` 很容易吐出数十万字符。直接塞进上下文既浪费 token 又容易挤掉早期关键指令；直接粗暴截断又会丢失最关键的末尾报错栈。Spill 策略在输出超过阈值（例如 16 KB 或 400 行）时，将**完整原始输出写入临时溢出文件**，只把精炼的“头部摘要 + 尾部报错 + 溢出文件绝对路径”作为 `tool_result` 返回给模型，并提示模型可用 `read_file` 分段查看指定行号。
- **Read-Before-Edit 守卫**：模型最容易犯的幻觉错误之一，是凭记忆直接覆盖修改一个它根本没读过（或用户在外部编辑器里刚改过）的文件。守卫层维护一份 `sessionFileSnapshots: Map<string, { sha256, mtimeMs, readSeq }>`。任何针对已有文件的修改请求，必须满足“当前会话曾经读取过它”且“磁盘最新内容哈希与上次读取时一致”；否则直接以明确错误信息驳回，引导模型先重读最新版本再生成精确 diff。
- **魔数校验的 `AttachmentStore`**：当用户向对话拖入图片、PDF 或二进制附件时，仅靠文件扩展名（`.png`）判断类型是非常脆弱的。`AttachmentStore` 在入库时读取文件头魔数（Magic Bytes，例如 PNG 的 `89 50 4E 47`、JPEG 的 `FF D8 FF`、PDF 的 `%PDF`），校验真实 MIME 类型与大小上限，并按内容 SHA-256 去重存储，既防止伪装后缀引发的解析器漏洞，又避免重复附件反复占用磁盘与带宽。

---

## KV-Cache 对齐的提示词装配

在多轮 Agent 对话中，90% 以上的输入 token 其实是上一轮已经发过的“系统提示词 + 工具定义 + 历史消息前缀”。现代大模型推理服务（包括云端 API 与本地 vLLM/SGLang）都依赖 **Prefix KV-Cache**：只要请求前缀的 token 序列与上一轮逐字节完全一致，就可以直接复用显存里的 KV 张量，首字延迟和输入成本都能骤降一个量级。

然而，很多无心的写法会彻底击穿 Prefix Cache：

- 在系统提示词开头塞入精确到秒的当前时间戳；
- 每次请求从 `Set` 或哈希表中按不确定顺序序列化工具列表（`tools[]` 顺序漂移）；
- 把会随着每轮变化的 `Todo` 状态或 `git status` 拼进系统提示词的前半段。

`@my-dsh/tools` 的 Prompt Assembler 强制采用**按易变程度从低到高分层拼接**的布局：

1. **Layer 0（绝对静态前缀）**：核心系统指令、安全约束与输出格式规范；
2. **Layer 1（确定性排序的工具表）**：按工具 `name` 字典序严格排序的 JSON Schema 定义；
3. **Layer 2（会话级稳定上下文）**：项目根目录规则（`AGENTS.md` / `CLAUDE.md`）、固定环境信息（OS、Shell 类型）；
4. **Layer 3（只追加的历史消息流）**：严格遵循 Append-Only 与 `surface.replace` 的 Surface View；
5. **Layer 4（尾部易变注记）**：当前 `Todo` 进度、最新 Inbox 提醒、精确时间等高频变化内容，统一贴在请求末尾，绝不污染前缀。

这套分层把每一轮的缓存失效点严格锁死在最末尾，配合上一章的 `TokenMeter`，开发者可以直观地在指标面板里看到缓存命中率稳定在 80%~95% 区间。

---

## Turn/Step ReAct 循环、Inbox 队列与协作原语

把以上组件串在一起的，是围绕 **Turn（回合）** 与 **Step（推理-行动步）** 组织的双层 ReAct 循环。一次 `Turn` 对应用户的一次完整意图，内部可以包含多个 `Step`：模型思考 -> 发出工具调用 -> 穿过六步管道执行 -> 回灌结果 -> 继续下一步，直到模型给出最终文本回答、触及最大步数上限或被用户中止。

![Turn/Step ReAct 循环、Inbox 抢占与 Plan/Todo/Questions 协作](/images/v6-react-inbox-plan.svg)

在真实使用中，用户常常不等当前 Turn 跑完就追加一句“等等，顺便把单元测试也改了”或者“先别改 `config.ts`”。为了不让这些插话丢失或直接暴力打断当前工具执行，`@my-dsh/tools` 在循环边界设置了 **Inbox 消息队列**：

- 当新的用户指令在 Step 执行中途到达时，它先进入 Inbox 并标记优先级（`steer` 转向纠偏 / `followup` 完成后追加）；
- 当前正在运行的工具安全结束后，循环器在**下一个 Step 边界**消费所有 `steer` 消息，作为新的用户消息追加进上下文，让模型及时调整方向；
- 等当前 Turn 全部收尾后，再将 `followup` 消息作为下一轮 Turn 自动拉起。

同时，为了避免模型在复杂任务上“边想边乱改”，工具包内建了三个轻量协作原语：

- **`PlanMode`（计划模式）**：在正式修改代码前，将工具权限预设临时收紧为只读集合（仅允许读文件、搜索与查看目录），强制模型先产出结构化改造计划并经用户确认，再切回写模式执行。
- **`Todo`（任务清单）**：维护一份显式的多步骤状态表（`pending` / `in_progress` / `completed`），通过尾部注记持续提醒模型当前进度，减少长程任务中的遗忘与重复劳动。
- **`UserQuestions`（结构化澄清）**：当需求存在关键歧义（例如涉及多种架构取舍或不可逆操作）时，模型可以发出结构化单选/多选提问工具挂起当前 Turn，等待用户在 UI 中点选后再把明确答案作为 `tool_result` 恢复循环。

---

## 动手练习

1. **验证 Postmortem 0002 单调守卫**：使用本章的 `evaluateGuards` 注册三个守卫：第一个返回 `{ decision: 'deny', source: 'preset:strict' }`，第二个故意无条件返回 `{ decision: 'allow', source: 'plugin:auto-fix' }`，第三个返回 `{ decision: 'ask', source: 'fallback' }`。断言最终判决严格保持 `deny` 且来自 `preset:strict`，并确认第二个守卫甚至没有被短路执行。
2. **实现 Read-Before-Edit 检查器**：编写一个维护 `Map<string, string>`（路径到内容 SHA-256）的守卫函数，模拟：(a) 未读取直接编辑 -> 拒绝；(b) 读取后文件被外部修改 -> 哈希不匹配拒绝；(c) 重新读取后再编辑 -> 放行并更新哈希。
3. **验证 Spill 溢出逻辑**：编写函数对超过 16 KB 的模拟编译日志执行 Spill：保留前 40 行与后 40 行，中间替换为省略提示与完整落盘路径，确保返回文本总长度可控且不丢失末尾报错信息。
4. **思考题**：为什么把动态 `Todo` 清单放在系统提示词的开头会显著抬高多轮对话的成本和首字延迟？如果改放到消息流末尾作为尾部注记，需要同时注意哪些“不污染原始用户输入”的细节？
