# 04 多轮 Agentic RL、ARPO 与 my-dsh 闭环接入

前三章解决的是“单轮思考”：给定一道题，模型一次性生成长思维链和答案，验证器打分，参数更新。但真实的软件工程与研究任务很少是一锤子买卖——你必须先读仓库文件、运行测试看到报错堆栈、修改代码、再跑一次测试确认通过。把这种**带环境反馈的多轮工具调用循环**放进强化学习里，就是 2025–2026 年最活跃的 **Agentic RL** 方向。

这一章我们先拆解多轮 Agentic RL 与单轮 RLVR 的本质差异（尤其是 Observation Masking 与沙箱奖励设计），再讲清 **ARPO（Agentic Reinforced Policy Optimization）** 如何用熵触发自适应分叉解决多轮探索算力爆炸，接着梳理大规模 Agentic 任务合成管线的四个关键环节，最后把你亲手训练出来的本地 checkpoint 通过 OpenAI 兼容 SSE 接口接入 `my-dsh`，跑通从训练到真实工具调用的完整闭环。

---

## 多轮工具交互中的两个核心约束

当模型在一次对话里交替输出思考、工具调用、并接收沙箱返回的终端输出时，整条上下文序列长这样：

```text
[User]       修复 parse_config() 的空值崩溃 bug
[Assistant]  <think>先定位文件</think> <tool_call>read_file("config.py")</tool_call>
[Tool]       def parse_config(raw): return raw.strip().lower()
[Assistant]  <think>raw 为 None 会报错</think> <tool_call>edit_file(...)</tool_call>
[Tool]       pytest: 5 passed in 0.12s
```

要把这条轨迹送进 GRPO 训练，必须先处理两个在单轮问答里根本不存在的约束。

### 约束一：Observation Loss Mask（只对模型自己说的话求导）

这条序列里，`[User]` 和 `[Tool]` 片段是**外部环境硬塞进上下文的观测结果**，并不是策略模型 $\pi_\theta$ 自己采样出来的动作。如果你不做屏蔽，把整条序列一股脑丢进策略梯度里：
- 当这条轨迹最终修好 bug（$\hat{A}_i > 0$）时，模型会努力去“提高沙箱打印出 `5 passed` 的概率”，甚至开始在自己的思考里伪造终端报错或测试输出；
- 当轨迹失败（$\hat{A}_i < 0$）时，模型又会莫名其妙惩罚正常的代码文件内容。

因此工程实现里必须维护一个与 `token_ids` 等长的浮点掩码 `loss_mask`：凡是 `role == "assistant"` 的 token（包括 `` `<think>` `` 与工具调用参数）置 `1.0`；凡是 `role == "user"` 或 `role == "tool"` 的 token 一律置 `0.0`。这正是上一章 `distill_and_agentic_rl.py` 中 `build_agentic_loss_mask()` 完成的工作。

### 约束二：沙箱测试通过率作为确定性奖励

在多轮工程任务里，结果奖励来自隔离沙箱（容器或受限子进程）的真实执行结果。最常见的是二元奖励（全部单元测试通过得 `1.0`，否则 `0.0`），在课程学习早期也可以用部分通过率平滑冷启动：

$$R_{\text{sandbox}} = w_{\text{test}} \cdot \frac{N_{\text{passed}}}{N_{\text{total}}} + w_{\text{fmt}} \cdot \mathbb{I}[\text{tool\_call 合法}] - w_{\text{turn}} \cdot \max(0, K - K_{\text{budget}})$$

用三个数字看看各项的量级：假设一个任务共有 `5` 个测试，模型调用工具 `4` 轮（预算 `6` 轮），所有工具 JSON 合法，最终通过了 `4` 个测试。取 $w_{\text{test}} = 0.9$、$w_{\text{fmt}} = 0.1$、$w_{\text{turn}} = 0.05$，则总分 $= 0.9 \times 0.8 + 0.1 \times 1 - 0 = 0.82$。最后一项超轮次惩罚非常实用，能防止模型为了碰运气在沙箱里无限循环调 `bash`。

---

## ARPO：熵触发的自适应轨迹分叉

单轮 GRPO 里，一道题采样 $G = 8$ 条回复，代价只是 8 次自回归生成。但在多轮 Agentic RL 里，如果每道题从第 1 步开始就盲目独立跑 8 条完整轨迹，意味着每道题都要启停 8 个沙箱容器、重复读 8 遍相同的代码文件、重复跑 8 遍初始化测试——算力消耗直接翻倍甚至增长一个数量级，而且前半段大家干的事几乎一模一样。

**ARPO** 的核心洞察来自一个观察：在多轮交互里，模型**真正产生分歧和探索价值的时刻，往往恰好发生在外部工具返回了出乎意料的结果之后**。用三个数字算一下预测分布的香农熵 $H = -\sum_v p_v \log p_v$：

- 常规确定性步骤，模型非常笃定下一步写什么，词表 top-3 概率可能是 `[0.92, 0.05, 0.03]`，此时熵 $H_1 \approx 0.33$（低不确定性，不需要分叉）；
- 工具突然返回了一段陌生的异常堆栈，模型拿不准该先查配置、改依赖还是回滚代码，词表 top-3 概率摊平成 `[0.35, 0.35, 0.30]`，此时熵 $H_2 \approx 1.10$（高不确定性，正是探索多种解决策略的最佳分叉点！）。

![多轮 Agentic RL 与 ARPO：熵触发自适应分支与沙箱验证奖励](/images/v5-agentic-rl-arpo.svg)

ARPO 的具体执行流程非常克制：
1. 每道题先从共享前缀开始单路推进（复用同一个沙箱快照和 KV Cache 前缀）；
2. 记录初始生成步骤的基线熵 $H_{\text{base}}$；
3. 每次 `[Tool]` 返回观测结果后，计算下一步模型的预测熵 $H_t$；
4. 只有当 $H_t - H_{\text{base}} > \tau$（超过分叉阈值）且当前题目的总分支预算未耗尽时，才在这个节点把沙箱状态**分叉出多个并行子分支**（类似 `git worktree` 或容器快照），分别尝试不同的后续工具调用策略；
5. 最终所有叶节点轨迹按共享的组内奖励计算相对优势，更新策略。

这样一来，算力不再均匀浪费在千篇一律的“先 `read_file` 看一眼”上，而是精准集中在“遇到报错后怎么排障”这些高杠杆决策点。

---

## 大规模 Agentic 任务合成管线

与数学题可以从竞赛题库里直接抓取不同，高质量的多轮工具调用任务稀缺得多。工程团队通常会搭一条四步自动化合成管线：

1. **真实仓库与工具源采集**：抓取带真实 Issue/PR 历史的代码仓库、或带清晰文档的 API/SQL 环境，把依赖关系和初始提交状态结构化存档。
2. **可执行环境打包**：为每个任务构建最小可复现的容器镜像（或虚拟环境），固定依赖版本，屏蔽外网访问以保证验证结果稳定可复现，并附带一组隐藏的验收单元测试。
3. **双向验证过滤（Fail-to-Pass 校验）**：这一步决定数据池是否干净。每一道入池题目都必须同时通过两次测试——**打黄金补丁之前运行测试必须失败（确认任务确实存在待修复问题），打上黄金补丁之后运行测试必须全部通过（确认测试集没有坏掉且问题可解）**。缺少双向校验的任务池里往往混杂着大量环境损坏或测试本来就全过的假题。
4. **难度筛选入池**：用当前训练阶段的模型对候选任务各跑 $k$ 次（如 `pass@8`），保留**至少对一次、也至少错一次（$0 < \text{pass@k} < 1$）**的题目。全对的题对 RL 毫无信息量，全错的题同样产生零方差组，定期动态刷新这个难度窗口能让有限的沙箱算力始终花在刀刃上。

---

## 把自训 Checkpoint 接入 `my-dsh`

完成了预训练、SFT 与 RL（GRPO / ARPO）后，我们手头有了一个真实的本地权重文件（例如 `checkpoints/my-rl-model.pt`）。怎么验证它不仅能在数学基准上刷分，还能真正驱动一个终端或桌面 Agent 读写文件、跑测试？

靠的正是架构上最干净的**协议解耦**：Python 训练/推理侧只负责暴露一个兼容 OpenAI Chat Completions 规范的本地 SSE 服务（在 `llm-from-scratch/src/llm_scratch/inference.py` 中实现），TypeScript 侧的 `my-dsh` 完全不需要修改一行 Agent 主循环代码，只需改配置把模型端点指向本地端口即可。

![自训模型接入 my-dsh：从本地 checkpoint 到流式 Agent 闭环](/images/v5-llm-to-dsh-bridge.svg)

这条桥接链路里有三个关键字段必须严格对齐：

1. **流式传输格式**：请求体带 `"stream": true`，响应头设置 `Content-Type: text/event-stream; charset=utf-8`，每个增量块形如 `data: {"choices":[{"delta":{...}}]}\n\n`，结束时发送 `data: [DONE]\n\n`。
2. **思考与正文分离**：如果模型输出中包含 `` `<think>` `` 与 `` `</think>` ``，服务端可以在流式解析状态机里把标签内部的内容放进 `delta.reasoning_content`，把最终面向用户的回复放进 `delta.content`——这样 `my-dsh` 的 UI 就能天然把“思考折叠块”和“最终回答”分开渲染。
3. **工具调用解析**：当模型生成 `` `<tool_call>` `` JSON 片段时，服务端将其结构化组装为 OpenAI 标准的 `delta.tool_calls` 字段。

在 `my-dsh` 的模型配置文件（如 `models.yaml`）里，新增一个指向本地 SSE 服务的条目：

```yaml
models:
  - id: local-rl-ckpt
    provider: openai-compatible
    baseUrl: http://127.0.0.1:8000/v1
    apiKey: local-dev-token
    model: local-rl-ckpt
    supportsReasoning: true
    supportsTools: true
```

启动本地推理服务后，可以先用一条 `curl` 命令确认 SSE 流式分块和结束标记是否正常（此处直接测试协议连通性）：

```bash
curl -N http://127.0.0.1:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer local-dev-token" \
  -d '{
    "model": "local-rl-ckpt",
    "stream": true,
    "messages": [{"role": "user", "content": "请用两句话解释什么是 GAE。"}]
  }'
```

确认能看到连续吐出的 `data: {...}` 分块以及结尾的 `data: [DONE]` 后，切到 `my-dsh` 选择 `local-rl-ckpt`，就能直接让这个你从零写下的模型接管文件读取、代码修改与命令行执行。

更进一步，这条链路还能自然闭合为一条**本地数据飞轮**：`my-dsh` 默认把每次完整的多轮交互（用户指令、模型思考、工具调用、工具返回、最终状态）以追加写的方式落盘为 JSONL 会话日志。你只需写一个轻量脚本，把成功跑通测试的会话轨迹脱敏提取出来，用 `build_agentic_loss_mask()` 屏蔽掉 `tool` 与 `user` 的观测内容，再喂回下一轮 GRPO / ARPO 训练——**Agent 系统每一次真实使用产生的反馈，都能持续反哺本地模型变得更稳、更少犯错。**

---

## 动手练习

1. **验证 Observation Mask 行为**：在 `distill_and_agentic_rl.py` 中构造一个包含 `user`（3 token）、`assistant`（4 token）、`tool`（5 token）、`assistant`（3 token）的四段轨迹，调用 `build_agentic_loss_mask()`，断言总长度为 `15` 且 `mask.sum()` 严格等于 `7.0`（只有两段 `assistant` 参与梯度计算）。
2. **观察 ARPO 熵触发阈值**：用 `token_entropy()` 分别计算分布 `[0.92, 0.05, 0.03]`、`[0.70, 0.20, 0.10]` 与 `[0.35, 0.35, 0.30]` 的熵值，取第一组作为 `baseline_entropy`，测试 `threshold = 0.25` 时 `should_branch_arpo()` 在后两种情况下的判定结果。
3. **设计 Fail-to-Pass 校验脚本**：为你自己的某个小型 Python 工具仓库设计一道微型 Agentic 任务（一个故意注入的边界 bug + 一份 pytest 测试文件），写一段脚本自动验证“修改前必挂、打上补丁后必过”，体会双向验证如何过滤掉无效训练样本。
