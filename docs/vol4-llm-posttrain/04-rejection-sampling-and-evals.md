# 04 拒绝采样微调与自动化评测闭环

SFT 依赖高质量示范答案，DPO 依赖成对人类偏好。但当你把模型推进到数学推理、代码修复、工具调用这些领域时，人工编写海量逐步推理链（Chain-of-Thought）的成本高得惊人。反过来，这些领域都有一个极佳的天然红利：**判断答案对错往往比写出答案容易得多**——跑一遍 `pytest` 单元测试、比对一次符号数学等价、校验一次 JSON Schema，就能给出毫无主观幻觉的 0/1 确定性信号。

拒绝采样微调（Rejection Sampling Fine-Tuning，简称 RFT，在推理链自举文献中也常称作 STaR）正是建立在这条红利之上：让当前模型自己多想几种解法，用确定性验证器筛掉错误轨迹，只把通过验证的推理过程回流训练自己。这一章我们先讲透 **Pass@k → Pass@1** 的迭代自举机制与合成数据防退化护栏，再亲手搭建一套覆盖指令遵循、JSON Schema 合规、工具调用准确率与数学/代码 `Pass@1` 的自动化评测线束（Eval Harness）。

---

## 为什么 Pass@k 可以转化为 Pass@1

在理解拒绝采样之前，先用三个具体数字算清楚一个反直觉却极为实用的指标——**无偏 `Pass@k` 估计**。

假设我们拿一道代码题让模型独立采样 $n = 10$ 次（使用温度 $T = 0.8$ 增加多样性），结果有 $c = 2$ 次通过了全部单元测试，$8$ 次失败。

- 单次生成就做对的概率（`Pass@1`）只有 $2 / 10 = 20\%$。
- 如果允许模型尝试 $k = 5$ 次、只要至少有 1 次通过就算成功，直接用朴素的 $1 - (1 - 0.2)^5$ 估算会有偏。无偏组合估计公式计算的是“从 10 次里任抽 5 次，**全部**抽到那 8 个失败样本的补集概率”：

$$\text{Pass@}k = \mathbb{E}_{\text{problem}} \left[ 1 - \frac{\binom{n - c}{k}}{\binom{n}{k}} \right]$$

代入 $n = 10, c = 2, k = 5$：

$$\text{Pass@}5 = 1 - \frac{\binom{8}{5}}{\binom{10}{5}} = 1 - \frac{56}{252} = 1 - 0.222 = 77.8\%$$

这个巨大的落差——`Pass@1 = 20%` 而 `Pass@5 = 77.8%`——揭示了后训练里一个极其重要的事实：**很多题目并不是模型“完全不会做”，而是正确的那条推理路径在当前概率分布里只排在第 3 到第 8 名，一次贪心解码（Greedy Decoding）刚好错过了它。**

拒绝采样微调（RFT / STaR）要做的事非常直白：

1. 对训练集中的每道题 $x$，用当前策略 $\pi_t$ 并行采样 $K$ 条候选推理轨迹 $\{y_1, y_2, \dots, y_K\}$（通常 $K = 8$ 到 $32$，温度 $T \in [0.7, 0.9]$）。
2. 把每条轨迹送进**确定性验证器**（沙箱 `pytest`、标准答案提取对比器、JSON Schema 校验器）。
3. **过滤与回流**：所有通过验证的轨迹进入 `PASS` 集合（每题保留 1–2 条最简洁清晰的解），用来做下一轮 SFT，把原本藏在 `Pass@k` 尾部的高质量路径抬升到 `Pass@1` 的概率头部。
4. **顺手构造 DPO 负样本**：对于同一道题既有 `PASS` 又有 `FAIL` 的情况，把 `PASS` 当作 `chosen`、`FAIL` 当作 `rejected`，直接构成**同分布（On-Policy）的困难偏好对**，喂给上一章的 DPO 或 SimPO 做对比拉斥，效果通常远好于从其他无关模型凑来的离线负样本。

![拒绝采样微调（RFT / STaR）与确定性验证器闭环](/images/v4-rejection-sampling-rft.svg)

---

## 合成数据质量护栏：防止模型坍缩

自我采样 + 自我训练听起来像一台永动机，但如果不加质量护栏，连跑 3 轮后模型几乎必然退化。工程里最常见的三种合成数据事故如下：

1. **伪正样本（Right Answer, Wrong Reasoning）**：在判断题、选择题甚至部分数学题里，模型可能在推理过程中算错了关键符号，却阴差阳错蒙对了最终数字。把这种轨迹当正样本回流，等于教模型“可以胡乱推导，只要最后猜对就行”。缓解措施是引入规则检查（例如禁止在 `` `<think>` `` 段出现明显重复死循环、检查关键中间断言）或交叉验证推理步一致性。
2. **题目偏食（Easy-Problem Bias）**：如果每道简单题在 16 次采样里通过了 16 次，全部放进训练集，而难题 16 次只通过了 1 次，那么训练集就会被简单题淹没 16 倍。**严格限定每道题最多保留 1 到 2 条通过样本**，必要时对 `pass_rate` 处于 `10%–70%` 之间的“半熟难题”做优先加权。
3. **模型坍缩（Model Collapse）**：长期只在模型自己生成的数据上重复训练，输出分布的尾部多样性会逐轮萎缩，语言风格变得越来越僵硬、模板化、重复高频短语。工程上必须守住三条底线：
   - **黄金锚点混入**：每一轮 RFT 都混入一定比例（如 15%–30%）的真实人类编写或高水准外部黄金样本。
   - **N-gram 去重与长度约束**：用 MinHash 或 5-gram Jaccard 相似度去掉同题雷同解法，并拒绝超长啰嗦轨迹。
   - **始终从干净检查点出发**：在很多工业实践里，每一轮 RFT 都会合并累计的精选数据后**重新从原始 Base/SFT 检查点启动训练**，而不是在上一轮已经被微调过多次的模型上反复叠加梯度。

---

## 构建多维自动化评测线束（Eval Harness）

后训练阶段最危险的盲飞方式，就是“看了看训练 loss 下降，又随便聊了两句觉得不错，就准备上线”。一个微调版本可能在客服话术上变好听了，却同时悄悄把 JSON 输出格式破坏了 8%，或者在数学题上退步了 5 个百分点。

![后训练多维评测雷达与发布门禁矩阵](/images/v4-posttrain-eval-radar.svg)

真正可靠的评测线束应当尽量**去主观化、可自动化、可复现**，并且同时覆盖四个正交维度：

1. **指令遵循（Deterministic Instruction Constraints）**：检查回答是否严格满足 prompt 提出的硬性程序约束——例如“不超过 120 字”、“必须包含恰好 3 个二级标题”、“严禁出现某个禁用词”、“必须以指定句子结尾”。这类断言零 API 成本、100% 可复现。
2. **JSON Schema 严格合规率**：在 Agent 和后端工具链里，模型输出往往直接喂给 `json.loads()`。评测必须测量**零包裹直接解析成功率**（是否偷加了 ```` ```json ```` 围栏或多余解释文字）、必填字段齐全率以及字段类型匹配率。
3. **工具调用准确率（Tool Calling Accuracy）**：不仅测试“需要调工具时是否选对了函数名和参数值”，还必须包含**负样本（不需要调工具的普通闲聊）**，用来抓出模型的过度调用幻觉。
4. **数学与代码 `Pass@1` / `Pass@k`**：使用标准化答案抽取器（匹配 `\boxed{...}` 或末尾数值）与沙箱单元测试执行器，同时记录 `Pass@1` 和 `Pass@k`。当两者的差距仍然很大时，说明模型的知识边界已经够到该任务，继续做 RFT/DPO 仍有显著上升空间；当 `Pass@k` 本身也很低时，说明瓶颈在预训练基座或 SFT 示范质量上。

### 如何维护一份不“越跑越水”的黄金评测集

评测线束建好后，工程团队往往会在三个月内遇到两个慢性问题：

- **测试集泄漏（Data Contamination）**：如果不小心把评测题混进了 RFT 的采样池或 SFT 回放池，`Pass@1` 会突然跳涨 15 个点，给人一种突破性进展的错觉。每次构建训练语料前，必须对黄金评测集做严格的精确哈希与 N-gram 重叠剔除。
- **单次采样波动**：在非零温度（例如 `T = 0.7`）下评估几十道数学题，方差可能高达 ±4%。涉及上线决策的对比实验，建议统一使用 `T = 0.0`（贪心解码）测 `Pass@1`，或者在 `T = 0.7` 下固定采样次数 `n = 8` 取平均，避免把随机噪声误判为模型提升。
- **坏例回流规则**：线上用户每次反馈“JSON 解析失败”或“工具参数幻觉”，不要只把它修成一条训练样本；应该先脱敏后补进黄金回归集，确保未来每一个新版本的模型都不会重犯同样的错误。

---

## 实现 RFT 过滤器与自动化评测线束

下面的 `rft_eval.py` 给出了完整的纯 Python 参考实现，包含无偏 `pass_at_k` 组合计算、带重复度/长度护栏与每题限流的 RFT 过滤/配对器，以及一套涵盖指令约束、JSON Schema、工具调用与数学答案比对的评测线束 `EvalHarness`。

```python
# llm-from-scratch/src/llm_scratch/rft_eval.py
from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Sequence


def pass_at_k(n: int, c: int, k: int) -> float:
    """
    无偏 Pass@k 组合估计：1 - C(n - c, k) / C(n, k)。
    """
    if k <= 0 or n <= 0 or k > n:
        raise ValueError(f"非法参数: n={n}, c={c}, k={k}")
    if c <= 0:
        return 0.0
    if n - c < k:
        return 1.0
    return 1.0 - math.comb(n - c, k) / math.comb(n, k)


def has_excessive_repetition(text: str, ngram: int = 5, max_dup_ratio: float = 0.25) -> bool:
    """检测输出中是否存在严重 N-gram 复读死循环。"""
    tokens = text.split()
    if len(tokens) < ngram * 4:
        return False
    seen: set[tuple[str, ...]] = set()
    dups = 0
    total = len(tokens) - ngram + 1
    for i in range(total):
        gram = tuple(tokens[i : i + ngram])
        if gram in seen:
            dups += 1
        else:
            seen.add(gram)
    return (dups / total) > max_dup_ratio


@dataclass(frozen=True)
class SampledRollout:
    prompt: str
    response: str
    passed: bool
    meta: dict[str, Any] = field(default_factory=dict)


def filter_and_pair_rft(
    grouped_rollouts: Sequence[Sequence[SampledRollout]],
    max_sft_per_prompt: int = 2,
    max_chars: int = 4000,
) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    """
    从按 prompt 分组的 K 条采样轨迹中筛选：
    1. sft_records: 通过验证且无严重复读的高质量正样本（每题限流防偏食）
    2. dpo_pairs: 同题内 PASS vs FAIL 的同分布困难偏好对
    """
    sft_records: list[dict[str, str]] = []
    dpo_pairs: list[dict[str, str]] = []

    for rollouts in grouped_rollouts:
        if not rollouts:
            continue
        prompt = rollouts[0].prompt
        good = [
            r
            for r in rollouts
            if r.passed and 0 < len(r.response.strip()) <= max_chars and not has_excessive_repetition(r.response)
        ]
        bad = [r for r in rollouts if not r.passed and len(r.response.strip()) > 0]

        # 按长度升序优先保留简洁清晰的解
        good_sorted = sorted(good, key=lambda r: len(r.response))
        dedup_good: list[SampledRollout] = []
        seen_texts: set[str] = set()
        for r in good_sorted:
            key = r.response.strip()
            if key not in seen_texts:
                seen_texts.add(key)
                dedup_good.append(r)

        chosen_slice = dedup_good[:max_sft_per_prompt]
        for r in chosen_slice:
            sft_records.append({"prompt": prompt, "completion": r.response})

        if chosen_slice and bad:
            # 选取长度最接近 chosen 的失败样本，减少 DPO 的长度偏置
            chosen = chosen_slice[0]
            hard_negative = min(bad, key=lambda r: abs(len(r.response) - len(chosen.response)))
            dpo_pairs.append(
                {
                    "prompt": prompt,
                    "chosen": chosen.response,
                    "rejected": hard_negative.response,
                }
            )

    return sft_records, dpo_pairs


def extract_boxed_answer(text: str) -> str | None:
    """提取数学回答中最后一个 \\boxed{...} 内的标准答案。"""
    matches = re.findall(r"\\boxed\{([^{}]+)\}", text)
    if matches:
        return matches[-1].strip()
    return None


def check_json_schema(text: str, required_types: dict[str, type]) -> tuple[bool, str]:
    """
    严格检查零包裹 JSON 解析成功率与必填字段类型。
    """
    try:
        obj = json.loads(text.strip())
    except json.JSONDecodeError as exc:
        return False, f"json_decode_error: {exc.msg}"

    if not isinstance(obj, dict):
        return False, "root_not_object"

    for key, expected_type in required_types.items():
        if key not in obj:
            return False, f"missing_key: {key}"
        if not isinstance(obj[key], expected_type):
            return False, f"wrong_type: {key} expected {expected_type.__name__}"
    return True, "ok"


def check_tool_call(
    prediction: dict[str, Any] | None,
    expected_name: str | None,
    expected_args: dict[str, Any] | None = None,
) -> bool:
    """
    同时支持正样本（必须调对函数名与参数）和负样本（expected_name=None 时不得幻觉调用）。
    """
    if expected_name is None:
        return prediction is None
    if prediction is None:
        return False
    if prediction.get("name") != expected_name:
        return False
    if expected_args is None:
        return True
    actual_args = prediction.get("arguments", {})
    return all(actual_args.get(k) == v for k, v in expected_args.items())


@dataclass
class EvalSuiteResult:
    instruction_acc: float
    json_compliance: float
    tool_acc: float
    math_pass1: float

    def passes_release_gate(
        self,
        min_instruction: float = 0.85,
        min_json: float = 0.98,
        min_tool: float = 0.90,
        min_math: float = 0.60,
    ) -> tuple[bool, list[str]]:
        failures: list[str] = []
        if self.instruction_acc < min_instruction:
            failures.append(f"instruction_acc={self.instruction_acc:.3f} < {min_instruction}")
        if self.json_compliance < min_json:
            failures.append(f"json_compliance={self.json_compliance:.3f} < {min_json}")
        if self.tool_acc < min_tool:
            failures.append(f"tool_acc={self.tool_acc:.3f} < {min_tool}")
        if self.math_pass1 < min_math:
            failures.append(f"math_pass1={self.math_pass1:.3f} < {min_math}")
        return len(failures) == 0, failures


def run_eval_harness(
    generate_fn: Callable[[str], str],
    instruction_cases: Sequence[tuple[str, Callable[[str], bool]]],
    json_cases: Sequence[tuple[str, dict[str, type]]],
    tool_cases: Sequence[tuple[str, str | None, dict[str, Any] | None]],
    math_cases: Sequence[tuple[str, str]],
) -> EvalSuiteResult:
    """运行四维自动化评测线束并返回聚合得分。"""
    inst_hits = sum(1 for prompt, predicate in instruction_cases if predicate(generate_fn(prompt)))
    json_hits = sum(1 for prompt, schema in json_cases if check_json_schema(generate_fn(prompt), schema)[0])

    tool_hits = 0
    for prompt, exp_name, exp_args in tool_cases:
        raw = generate_fn(prompt).strip()
        pred: dict[str, Any] | None = None
        if raw and raw != "NONE":
            try:
                parsed = json.loads(raw)
                pred = parsed if isinstance(parsed, dict) else None
            except json.JSONDecodeError:
                pred = None
        if check_tool_call(pred, exp_name, exp_args):
            tool_hits += 1

    math_hits = 0
    for prompt, gold in math_cases:
        extracted = extract_boxed_answer(generate_fn(prompt))
        if extracted is not None and extracted == gold.strip():
            math_hits += 1

    return EvalSuiteResult(
        instruction_acc=inst_hits / max(1, len(instruction_cases)),
        json_compliance=json_hits / max(1, len(json_cases)),
        tool_acc=tool_hits / max(1, len(tool_cases)),
        math_pass1=math_hits / max(1, len(math_cases)),
    )
```

把这套线束接到你的 CI 或训练流水线尾部后，每一次改动学习率、更换 LoRA 秩、或者混入新一轮 RFT 合成数据，都能在几分钟内拿到一张可对比的四维体检表。只要某一项指标触发 `passes_release_gate()` 失败，就立刻阻断替换，不让退化悄悄流入生产环境。

---

## 动手练习

1. **手算与校验 `pass_at_k`**：分别计算 `(n=10, c=2, k=1)`、`(n=10, c=2, k=5)` 和 `(n=10, c=2, k=10)` 的无偏估计值，再验证当 `n - c < k` 时为什么返回值恒等于 `1.0`。
2. **测试伪复读与长度配对**：构造一组包含 1 道题的 4 条 `SampledRollout`（其中 1 条通过但满篇重复同一个短语，1 条通过且简短，2 条失败且长度差异很大）。运行 `filter_and_pair_rft`，检查 `sft_records` 是否成功剔除了复读解，以及 `dpo_pairs` 是否选中了长度最接近正样本的困难负样本。
3. **运行微型评测门禁**：用一个简单的字典映射桩函数作为 `generate_fn`，构造各 3 道指令约束、JSON Schema、工具调用（含 1 道不应调用的负样本）和 `\boxed{...}` 数学题，跑通 `run_eval_harness` 并触发一次门禁阻断与一次通过。
