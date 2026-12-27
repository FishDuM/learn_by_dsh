# 别靠猜修 Bug：系统化调试与红-绿-重构 TDD

写代码这件事，真正拉开效率差距的往往不是敲键盘的速度，而是**程序行为和你想的不一样时，你怎么查**。

新手面对一个报错，很容易陷入“改一行试试、不行再改另一行试试”的循环，或者把整段报错一股脑丢给模型祈祷它猜中原因。偶尔能蒙对，但只要 Bug 藏在异步时序、边界条件或者多个工具调用的交互里，靠猜很快就会把代码改得越发不可控。

这一篇聊两套工程里经得起时间检验的工作方法：一套是用来**拆解现有故障**的系统化调试五步法（包括调用栈过滤和 `git bisect`），另一套是用来**从源头减少故障**的 TDD（测试驱动开发）红-绿-重构节奏——尤其是它为什么特别适合用来写 Agent 和 LLM 相关代码。

![调用栈自顶向下定位与 git bisect 二分排错](/images/f06-stack-trace-bisect.svg)

## 1. 系统化调试的五步节奏

有经验的工程师遇到 Bug，脑子里走的通常是一条很稳定的路径，而不是东一榔头西一棒槌：

1. **稳定复现（Reproduce）**：先搞清楚在什么输入、什么环境变量、什么命令下，这个错误**必定**出现。一个时有时无的问题，没法验证你到底修没修好。
2. **缩小到最小复现（Shrink to Minimal Repro）**：如果故障藏在一套包含网页界面、模型请求、数据库读写的完整流程里，排查成本太高。试着把无关的层一层层剥掉，直到留下一段十几行、能在几百毫秒内跑出同样错误的小脚本或单元测试。
3. **自顶向下读调用栈（Read the Stack Trace）**：报错信息通常不会撒谎，它只是把你真正关心的那一行藏在了一堆框架和运行时内部调用的噪音中间。
4. **用二分法定位引入提交（Bisect History）**：如果某个功能“上周明明还是好的”，不要靠肉眼翻几十个 PR。交给 `git bisect`，用对数级的步数把罪魁祸首揪出来。
5. **检查真实状态而不是猜（Inspect State）**：在关键路径上打印真实的字节、类型、时间戳或打断点，直接看内存里的值是什么，而不是“我以为这个变量应该是字符串”。

这五步里，很多人最容易跳过第二步和第五步。跳过“最小复现”，每次验证都要等半分钟跑整个流程，耐心很快耗尽；跳过“检查真实状态”，就会对着自己脑补的程序行为空想半天，其实真实输入里可能只是多了一个换行符或者少了一个 `await`。

## 2. 从调用栈里挑出“第一行属于你的代码”

在 Node.js 和 TypeScript 里抛错时，控制台打出来的调用栈（stack trace）经常有二三十行，里面混杂着 `node:internal/process/task_queues`、`node_modules/vitest/...` 等大量底层帧。

初学者习惯从最底下往上看，或者盯着第一行内部报错发呆。更稳妥的做法是**自顶向下扫描**，跳过所有属于运行时和第三方依赖的帧，找到**第一行指向你自己项目源代码的调用帧（first user frame）**——那里通常就是把异常数据传进去、或者触发错误假设的直接现场。

在 `my-dsh/packages/ui-labs/src/git-debug-tdd.ts` 的调试实验工具里，我们专门写了一个 `findFirstUserFrame` 辅助函数来表达这个直觉：

```ts
export interface StackFrame {
  raw: string
  file: string
  line: number
  column: number
  isInternal: boolean
}

const INTERNAL_PATTERNS = [
  /^node:/,
  /node_modules/,
  /\(internal\//,
]

/**
 * 从 Error.stack 文本中解析调用帧，并找出第一帧属于用户仓库代码的帧。
 */
export function findFirstUserFrame(stack: string): StackFrame | null {
  const lines = stack.split(/\r?\n/)

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('at ')) continue

    const match = trimmed.match(/^(?:at\s+.*?\s+\(|at\s+)(.+):(\d+):(\d+)\)?$/)
    if (!match) continue

    const [, file, lineNo, colNo] = match
    const isInternal = INTERNAL_PATTERNS.some((re) => re.test(file))

    if (!isInternal) {
      return {
        raw: trimmed,
        file,
        line: Number(lineNo),
        column: Number(colNo),
        isInternal: false,
      }
    }
  }

  return null
}
```

把一段混乱的堆栈丢给这个函数，它会自动略过所有 `node:` 内置模块和 `node_modules` 里的框架代码，直接把你带到最靠近案发现场的业务文件与行号。

当然，找到第一帧用户代码不等于“根因一定就在这一行”——有时是上一层传进来的 `undefined` 在这里炸了。但它是你**放下猜测、开始检查真实状态**的最好起点：打开那个文件那一行，确认传入的参数到底长什么样，然后再决定要不要顺着调用栈继续往下追一帧。

## 3. 用 `git bisect` 把百次提交压成几步

面对“昨天还是好的，今天挂了”的回归问题（regression），人类顺着 `git log` 一个个翻非常低效。如果你知道一个“确定是坏的”提交（比如当前 `HEAD`）和一个“确定是好的”提交（比如某个旧 tag 或一周前的提交），`git bisect` 可以帮你自动做二分查找。

数学上很划算：如果中间隔着 1024 次提交，逐个排查最坏要查 1024 次，而二分查找只需要 $\log_2 1024 = 10$ 次。

手动模式只有四条命令：

```bash
# 1. 启动二分查找
git bisect start

# 2. 标记当前提交是坏的
git bisect bad HEAD

# 3. 标记已知正常的旧提交
git bisect good v1.2.0

# 4. Git 会自动检出中间提交；你跑完验证后，告诉它这次是好是坏
git bisect good   # 或 git bisect bad
```

如果更进一步，你已经按前面第二步写好了一个**能在几秒内退出 0（正常）或非 0（复现故障）的自动化命令**，可以直接交给 `git bisect run`：

```bash
git bisect start HEAD v1.2.0
git bisect run pnpm vitest run my-dsh/packages/util/src/safe-path.test.ts
```

你甚至不需要坐在屏幕前手动敲 good/bad。Git 会自己不断跳到区间中点、运行测试、根据退出码缩小一半范围，最后准确停在**第一次引入 Bug 的那个提交**上，并把它的哈希、作者和提交说明打印给你。

查完之后别忘了收尾，让仓库回到正常的分支状态：

```bash
git bisect reset
```

顺带提醒一个细节：在 `git bisect run` 里使用的验证脚本或临时测试文件，最好放在仓库外部（比如 `/tmp/repro.mjs`）或者用未跟踪文件方式运行，以免 Git 在切换历史提交时提示文件冲突，或者把你刚写的测试文件也跟着检出切走了。

![TDD 红-绿-重构循环节奏](/images/f06-tdd-red-green-refactor.svg)

## 4. TDD 的红-绿-重构节奏

前面讲的都是“Bug 已经发生了怎么抓”。而 TDD（Test-Driven Development，测试驱动开发）做的是相反的事：在写实现代码之前，先用一个小测试把“什么叫对”钉死。

它的节奏只有简单的三拍，循环往复：

1. **红（Red）**：写一个针对当前最小需求的测试，然后**亲手跑一次，看它失败**。这一步的关键不只是“先写测试”，而是要确认它确实是**因为功能还没实现而失败**（而不是语法写错、路径引错或者根本没被测试框架跑起来）。
2. **绿（Green）**：写**恰好能让这个测试通过的最简实现**。此时刻意克制过度设计，不要急着抽工厂类、写通用插件或者考虑半年后的扩展性。先让灯变绿。
3. **重构（Refactor）**：在测试全绿的保护下，放心整理命名、消除重复、拆分过长的函数。每次改完再跑一遍测试——只要还是绿灯，你就知道行为没有被意外改坏。

很多开发者试过两次 TDD 就放弃了，原因往往是把第一拍“红”写得太大了：一口气想把整个模块的所有边界情况全测完，结果红灯一亮就是两个小时。健康的红-绿-重构循环通常很短，一轮只要几分钟：

- 先测最基础的正常路径（红 → 绿 → 重构）；
- 再加一条空输入或超长输入的边界测试（红 → 绿 → 重构）；
- 再加一条异常输入或超时取消的测试（红 → 绿 → 重构）。

这样写完一个模块时，你不仅得到了一份结构清爽的代码，还顺手攒下了一套真正有价值的回归测试网。以后无论谁（包括 AI Agent）想改这段代码，只要跑一遍测试就知道有没有破坏原有契约。

## 5. 为什么 Agent 和 LLM 代码尤其需要 TDD

传统业务代码通常是确定性的：同样的输入跑一百次，结果完全一样。但 Agent 和 LLM 应用不一样，它天生带着几种让人头疼的特性：

- **模型输出是概率性的**：今天返回合规 JSON，明天可能多包了一层 Markdown 代码围栏，后天可能漏掉一个必填字段。
- **工具调用有副作用**：读写文件、执行子进程、调外部 API，一旦重试逻辑或路径校验出错，代价远比页面样式错位大得多。
- **失败模式往往藏在“缝隙”里**：超时取消（`AbortSignal`）、流式分片被从 UTF-8 多字节字符中间切断、模型连续幻觉调用不存在的工具——这些情况靠“手动跑两次聊天界面看看感觉对不对”，几乎不可能稳定覆盖。

在给这类代码写测试时，有一个非常实用的边界划分原则：**把“非确定性的模型推理”隔离在接口外面，用确定性的测试把你自己的工程骨架全部锁住**。

具体做法通常是：

1. **注入可控的依赖**：把真实的 LLM 客户端、系统时钟、文件目录替换成接口或可传入的参数。测试里直接喂给它一个“假的响应流”——模拟返回半截 JSON、返回带 Markdown 围栏的结果、或者中途抛出 429 限流错误。
2. **测契约，不测措辞**：不要去断言模型生成的中文解释是不是一字不差等于某句话；要断言**解析器是否能正确提取工具参数、校验器是否能拒绝非法路径、重试器是否严格遵循最大重试次数和退避策略**。
3. **先写回归测试，再修线上问题**：每次遇到一个 Agent 翻车的真实对话或工具调用记录，先把它脱敏后浓缩成一个失败的 Red 测试，亲手确认它复现了同样的故障，再去修代码让它变 Green。这样踩过的每一个坑，都会变成以后不再踩的护栏。

## 动手练习

1. **练习从调用栈提取第一帧用户代码**：

在终端里用 `node -e` 生成一段包含运行时内部帧与用户帧的真实堆栈（或者把你项目里最近一次报错粘进测试文件），写一个 10 行以内的小脚本调用类似 `findFirstUserFrame` 的逻辑，确认它能准确跳过 `node:` 和 `node_modules` 帧，只打印最先指向你代码的路径与行号。

2. **亲手跑一次自动化的 `git bisect run`**：

```bash
mkdir -p /tmp/f06-bisect-lab && cd /tmp/f06-bisect-lab
git init -b main

cat > calc.mjs <<'EOF'
export const add = (a, b) => a + b
EOF
git add calc.mjs && git commit -m "c1: initial add"
git tag v0

for i in 2 3 4 5 6; do
  if [ "$i" -eq 4 ]; then
    echo "export const add = (a, b) => a + b + 1" > calc.mjs
  else
    echo "// step $i" >> calc.mjs
  fi
  git commit -am "c$i: update calc"
done

cat > /tmp/check-add.mjs <<'EOF'
import { add } from '/tmp/f06-bisect-lab/calc.mjs'
if (add(2, 3) !== 5) process.exit(1)
EOF

git bisect start HEAD v0
git bisect run node /tmp/check-add.mjs
git bisect reset
```

观察 Git 是如何用很少的步数直接定位到 `c4: update calc` 的。练习结束后清理 `/tmp/f06-bisect-lab` 和 `/tmp/check-add.mjs`。

3. **完成一轮红-绿-重构循环**：

在你的练习目录里新建一个 `parse-tool-json.test.ts` 和 `parse-tool-json.ts`（或用 Node 内置的 `node:test` + `node:assert`）。需求很明确：**从模型返回的文本中提取 JSON 对象，兼容外面可能包着的三反引号 Markdown 代码围栏**。

- **红**：先写一条测试，传入 ```` ```json\n{"tool":"read","path":"a.ts"}\n``` ````，期望返回 `{ tool: 'read', path: 'a.ts' }`；先写空实现让测试失败，确认失败原因符合预期。
- **绿**：用最简单的代码去掉首尾代码围栏并 `JSON.parse`，跑通测试。
- **重构**：再加一条“纯 JSON 没包围栏”和一条“非法 JSON 抛出明确错误”的测试，保持全绿后把解析逻辑整理干净。
