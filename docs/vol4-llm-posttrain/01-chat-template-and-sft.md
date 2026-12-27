# 01 对话模板与监督微调：从文本续写到指令遵循

预训练结束后的基座模型（Base Model）拥有丰富的语言统计规律与世界知识，但它并不知道自己是一个“对话助手”。当你输入“请用三句话解释 KV Cache”时，它很可能不会回答你的问题，而是接着往下续写：“请用三句话解释 FlashAttention。请用三句话解释 PagedAttention。”因为在预训练的万亿 token 语料里，“一个问题后面紧跟着另一个问题”正是互联网题库、论坛列表和教材习题的常见分布。

监督微调（Supervised Fine-Tuning，简称 SFT）要做的，并不是往模型里重新灌输一遍百科知识——那是预训练的职责，SFT 的数据量通常只有预训练的万分之一到千分之一。SFT 的真正目标，是**重塑模型的条件分布边界，让它在看到特定角色标记时，从“文档续写模式”切换到“助手响应模式”，并且知道在说完之后主动停下来。**

这一章我们把 SFT 的工程底座从头搭起来：先拆解 ChatML 对话模板与特殊 token 的词表边界，再用具体的三组数字推导 **Assistant-Only Loss Masking**（`ignore_index=-100`）为什么不能省、为什么也不能把终止符误掩掉；接着分析 SFT 阶段最容易踩中的两个陷阱——过拟合与灾难性遗忘；最后给出一份可直接运行的 PyTorch SFT 训练脚本 `sft.py`，把序列移位对齐、动态掩码、梯度累积、验证集早停串成一条完整的工程链路。

---

## 基座续写与指令遵循的分布错位

在预训练阶段，训练目标对整条序列上的每一个 token 一视同仁：给定前文 $x_{<t}$，最大化下一个 token $x_t$ 的对数概率。无论当前位置是一段网页标题、一段代码注释、还是用户提出的问题，交叉熵损失都会给它分配相同的权重。

假设我们把一条对话样本直接拼成普通文本：

```text
用户：解释 KV Cache 的作用。
助手：它缓存历史注意力层算出的 K 和 V 张量，避免解码时重复计算。
```

如果此时直接拿预训练的损失函数去训练，会发生两件糟糕的事情。第一，模型在“用户：解释 KV Cache 的作用。”这段文本上也会产生梯度，相当于强迫模型去背诵用户可能的提问措辞，而不是专注于提升回答质量。第二，模型没有明确的语义边界去区分“这句话是谁说的”，当用户输入恰好出现“助手：”字样时，或者多轮对话交替出现时，模型很容易串戏、自己替用户继续提问，或者回答结束后停不下来。

SFT 通过两项看似朴素却至关重要的设计解决了这个问题：**用不可拆分的结构化特殊 token 固定对话协议**，以及**只在助手回复区间计算交叉熵损失**。

---

## ChatML 协议与特殊 Token 设计

为了避免角色标记与正文冲突，工业界普遍采用显式的 Chat Template。以广泛使用的 ChatML 格式为例，每一轮消息都由 `` `<|im_start|>` `` 和 `` `<|im_end|>` `` 成对包裹，紧随 `` `<|im_start|>` `` 之后的是角色名（`system`、`user`、`assistant` 或 `tool`）和一个换行符：

```text
<|im_start|>system
你是一个严谨的分布式系统工程师，回答问题先给结论再给依据。<|im_end|>
<|im_start|>user
为什么 Ring AllReduce 的通信量与节点数 N 几乎无关？<|im_end|>
<|im_start|>assistant
因为在环状拓扑中，每个节点在每一步只与左右邻居交换大小约为 S/N 的分片。
经过 2(N-1) 步后，总发送量为 2(N-1)S/N，当 N 增大时收敛到常数 2S。<|im_end|>
```

这里有一个极其容易被忽略的分词器细节：**`` `<|im_start|>` `` 和 `` `<|im_end|>` `` 必须作为独立的特殊 token（Special Token）注册进 tokenizer 词表，而不是让 BPE 把它切碎成 `` `<` ``、`` `|` ``、`im`、`_`、`start`、`>` 等十几个普通子词。**

为什么这一点如此关键？有两个原因。其一，如果特殊标记被切碎成普通文本，用户在 prompt 里故意输入一段相同的字符就会触发伪造的角色切换，造成最基础的提示词注入（Prompt Injection）。其二，在词表里为 `` `<|im_end|>` `` 分配唯一的整数 ID 后，推理引擎的停止条件就从低效的字符串正则匹配变成了单次整数相等判断 `next_token_id == im_end_id`。

对于预训练时未预留这些槽位的基座模型，扩充词表通常包含两个动作：调用 `tokenizer.add_special_tokens(...)` 添加新 token，然后调用 `model.resize_token_embeddings(len(tokenizer))` 扩展嵌入矩阵与输出头（LM Head）。新扩出来的那几行权重切忌保持随机大值初始化，工程上通常用现有词表嵌入矩阵的均值加上极小噪声来初始化，或者直接从原 `` `<eos>` `` 的嵌入向量复制一份作为起点，这样在第 0 步训练时不会因为新 token 的 logit 尖峰炸掉损失。

---

## Assistant-Only Loss Masking 与精确移位

理解 SFT 损失掩码之前，先看一个只有 3 个有效 token 的极简数字例子，把“平均损失的分母”算清楚。

假设一条序列总共有 10 个位置（索引 0 到 9），其中前 7 个位置属于 `system` 与 `user`（我们不想在这些位置算 loss），后 3 个位置属于 `assistant` 正文及终止符 `` `<|im_end|>` ``。假设模型在这 10 个位置上各自算出的逐 token 交叉熵分别是：

- 前 7 个提示词位置：每个损失都是 `2.0`，合计 `14.0`
- 后 3 个助手回复位置：损失分别是 `0.6`、`0.9`、`1.5`，合计 `3.0`

如果我们没有做掩码，整条序列的平均损失是 $(14.0 + 3.0) / 10 = 1.70$，其中超过 82% 的梯度都在逼模型背诵提示词。

如果我们把前 7 个位置的损失置为 0，但粗心大意地仍然用总长度 `10` 当分母，那么算出的损失会变成 $3.0 / 10 = 0.30$。这同样是错的——当一个 batch 里既有“1000 token 的长文档总结”又有“10 token 的短问答”时，短问答的真实有效梯度会被长 prompt 稀释掉两个数量级。

正确的做法是把非助手位置的标签设为 PyTorch `F.cross_entropy` 的默认忽略值 `ignore_index=-100`，分母只统计有效标签（`label != -100`）的个数。在这个 3-token 例子里，正确损失就是 $(0.6 + 0.9 + 1.5) / 3 = 1.00$。

![ChatML 多轮对话模板与 Assistant-Only Loss Masking 示意图](/images/v4-chat-template-masking.svg)

把它写成正式公式：给定输入 token 序列 $x = (x_1, x_2, \dots, x_T)$ 和二进制助手掩码 $m_t \in \{0, 1\}$（当 $x_t$ 属于任意一轮 `assistant` 的回复正文或其结束符 `` `<|im_end|>` `` 时 $m_t = 1$，否则 $m_t = 0$），SFT 的目标损失函数为：

$$\mathcal{L}_{\text{SFT}}(\theta) = - \frac{1}{\sum_{t=2}^{T} m_t} \sum_{t=2}^{T} m_t \log P_\theta(x_t \mid x_{<t})$$

注意求和下标是从 $t = 2$ 开始的，这对应代码里永远绕不开的**因果移位（Causal Shift）**。模型在位置 `i` 输出的 `logits[i]`，预测的是**下一个** token `input_ids[i + 1]`。因此，真正送入 `F.cross_entropy` 的张量必须对齐为：

- `shift_logits = logits[:, :-1, :]`
- `shift_labels = labels[:, 1:]`

如果忘了在 `labels` 上切片 `[1:]`，而是写成 `logits[:, :-1, :]` 对齐 `labels[:, :-1]`，模型在训练时会退化成“抄写当前输入”，验证损失会诡异地掉到 `0.0001`，但一到推理生成就满屏乱码。这种 off-by-one 错误在自研训练脚本里非常常见，最稳妥的防线是在第一个 batch 上把所有 `shift_labels != -100` 的 token 解码打印出来，肉眼确认第一词恰好是助手回复的第一个字，最后一个词恰好是 `` `<|im_end|>` ``。

### 为什么角色头通常掩码，而 `` `<|im_end|>` `` 绝不能掩码

在每一轮 `assistant` 片段内部，序列结构是 `` `<|im_start|>` `` + `assistant\n` + 回复正文 + `` `<|im_end|>` ``。

1. **角色头 `` `<|im_start|>` `` + `assistant\n`**：通常置为 `-100`。推理时这一段是由聊天模板代码直接拼在用户输入后面、交给模型做 prefill 的，模型根本不需要负责生成它。
2. **回复正文**：全部保留有效标签，这是模型学习任务解题思路与语气风格的核心区域。
3. **终止符 `` `<|im_end|>` ``**：**必须保留有效标签**。如果构造掩码的切片边界写成了左闭右开且漏掉了末尾的 `` `<|im_end|>` ``，模型在训练期间永远没见过自己应该什么时候停下来。推理时它往往会写出一段不错的答案，紧接着开始自言自语、重复上一句，或者凭空编造下一轮 `` `<|im_start|>` `` `user` 对话，直到撞上 `max_new_tokens` 上限。

### 变长序列 Packing 与注意力泄漏

工程里为了提高 GPU 利用率，常常把多条短对话首尾拼接成一条固定长度（例如 4096）的长序列，这种技巧叫 **Sequence Packing**。在 Packing 模式下，如果只是简单地把 `input_ids` 拼在一起，而依然使用默认的下三角因果掩码（Causal Mask），第二条对话的 token 就会在注意力计算里看到第一条对话的上下文，产生跨样本污染。

正确的 Packing 必须同时传入按文档 ID 生成的块对角注意力掩码（Block-Diagonal Mask，或在 FlashAttention 中传入 `cu_seqlens` 累积长度数组），并保证位置编码 `position_ids` 在每条新对话的 `` `<|im_start|>` `` 处重置为 `0`。如果你的数据量还不大、显存也够用，可以先用动态 padding（按 batch 内最长样本补齐，padding 位置 `labels=-100` 且 `attention_mask=0`）跑通基线，再在确认验证曲线健康后引入 Packing 提速。

### 梯度累积里的平均损失陷阱

当显存放不下大 batch（例如目标全局 batch 为 64，单卡 micro-batch 只能放 4）时，我们会用梯度累积跑 16 个 micro-batch 再调用一次 `optimizer.step()`。这里隐藏着一个隐蔽的数学偏差：如果每个 micro-batch 先对自己的有效 token 求均值再除以 16，那么一个只包含 20 个有效回复 token 的 micro-batch，与另一个包含 1200 个有效回复 token 的 micro-batch，会拥有完全相同的总梯度权重。短回复里的单个 token 权重被放大了 60 倍。

严谨的做法是在整轮梯度累积窗口内，先统计所有 micro-batch 的有效 token 总数 `total_valid_tokens`，每个 micro-batch 计算 `reduction="sum"` 的交叉熵损失后除以 `total_valid_tokens` 再反向传播。这样得到的梯度与真正一次性前向一个 64 样本大 batch 在数学上完全等价。

---

## 过拟合与灾难性遗忘的工程控制

第一次跑 SFT 的开发者常常会被一个假象迷惑：训练 loss 从 `2.3` 一路顺畅地降到 `0.4`，再降到 `0.08`，仿佛模型越来越聪明。但真正拿去测试时，却发现模型开始背诵训练集里的套话、对没见过的同义问法答非所问，甚至连原本基座模型能轻松算对的基础数学题和英文阅读理解也突然变差了。

这就是后训练阶段最核心的张力：**过拟合（Overfitting）与灾难性遗忘（Catastrophic Forgetting）**。

![SFT 过拟合与灾难性遗忘的损失曲线与能力权衡](/images/v4-sft-overfit-forgetting.svg)

预训练阶段学到的知识分布在数以十亿计参数的精密平衡中，而 SFT 数据集往往高度同质化（例如全部是中文客服问答，或者全部是某种固定格式的 JSON 输出）。如果学习率过大、或者把同一批高质量样本反复训练 5 到 10 个 epoch，参数位移 $\|\theta - \theta_0\|$ 会迅速把预训练阶段形成的通用语义子空间挤歪。

经验上，把 SFT 控制在健康甜点区间有四条可执行的工程防线：

1. **保守的学习率**：全量 SFT 的峰值学习率通常比预训练小 10 到 30 倍。对于 7B/8B 级别模型，常见起点在 `1e-5` 到 `2e-5` 之间，并配合 3%–5% 的线性 Warmup 和余弦退火到峰值学习率的 10%。
2. **克制的训练轮数**：绝大多数场景下 1 到 3 个 epoch 就已经足够。在 `val_loss` 开始连续上升、或验证集指令遵循得分不再提升时果断早停。千万不要盲目追求训练 loss 趋近于 0。
3. **通用能力回放（Data Mixing / Replay）**：如果你在做垂直领域（例如医疗、法律、代码审查）的 SFT，不要只喂 100% 的领域数据。通常混入 5% 到 15% 的高质量通用指令与基础推理样本，像锚点一样拉住基座的通用表征。
4. **控制数据质量优于堆砌数据量**：在 SFT 阶段，1 万条格式严密、逻辑自洽、回复风格统一的样本，通常远胜过 50 万条由低质量爬虫或弱模型拼接出的嘈杂对话。每增加一轮低质量数据，都是在给模型注入噪声和冗长废话。

---

## 用 PyTorch 实现完整的 SFT 训练循环

下面的 `sft.py` 实现了一个不依赖重量级上层包装框架、可直接读懂每一行张量变化的 SFT 训练骨架。它完整涵盖了四件关键工程实践：

1. 基于 ChatML 的确定性编码与 **Assistant-Only Loss Masking**（保留 `` `<|im_end|>` ``，掩码 `system`、`user` 与角色头）；
2. 支持多轮对话、动态 padding 与 `shift_logits / shift_labels` 严格对齐；
3. 按有效 token 总数加权的精确梯度累积（避免短回复梯度被放大）；
4. 独立验证集评估、学习率余弦退火、全局梯度裁剪与基于 `val_loss` 的最佳权重保存。

```python
# llm-from-scratch/src/llm_scratch/sft.py
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Protocol, Sequence

import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset


IGNORE_INDEX = -100


class ChatTokenizer(Protocol):
    """最小分词器协议：支持普通文本编码与特殊 token 查询。"""

    pad_token_id: int

    def encode(self, text: str, add_special_tokens: bool = False) -> list[int]:
        ...

    def convert_tokens_to_ids(self, token: str) -> int:
        ...


@dataclass(frozen=True)
class SFTConfig:
    max_seq_len: int = 2048
    lr: float = 2e-5
    min_lr_ratio: float = 0.1
    weight_decay: float = 0.01
    warmup_ratio: float = 0.05
    max_grad_norm: float = 1.0
    epochs: int = 2
    grad_accum_steps: int = 4
    device: str = "cuda" if torch.cuda.is_available() else "cpu"


def build_chatml_example(
    messages: Sequence[dict[str, str]],
    tokenizer: ChatTokenizer,
    max_seq_len: int,
) -> tuple[list[int], list[int]]:
    """
    将多轮对话编码为 (input_ids, labels)。
    只有每一轮 assistant 的正文与结尾 <|im_end|> 保留真实 token ID，
    system、user、角色前缀全部填入 IGNORE_INDEX (-100)。
    """
    im_start = tokenizer.convert_tokens_to_ids("<|im_start|>")
    im_end = tokenizer.convert_tokens_to_ids("<|im_end|>")
    newline_ids = tokenizer.encode("\n", add_special_tokens=False)

    input_ids: list[int] = []
    labels: list[int] = []

    for msg in messages:
        role = msg["role"].strip()
        content = msg["content"]

        header_ids = [im_start] + tokenizer.encode(f"{role}\n", add_special_tokens=False)
        content_ids = tokenizer.encode(content, add_special_tokens=False)
        end_ids = [im_end] + newline_ids

        if role == "assistant":
            # 角色头不计入 loss；正文与 <|im_end|> 必须计入 loss；末尾换行可选掩码
            turn_ids = header_ids + content_ids + end_ids
            turn_labels = (
                [IGNORE_INDEX] * len(header_ids)
                + content_ids
                + [im_end]
                + [IGNORE_INDEX] * len(newline_ids)
            )
        else:
            turn_ids = header_ids + content_ids + end_ids
            turn_labels = [IGNORE_INDEX] * len(turn_ids)

        input_ids.extend(turn_ids)
        labels.extend(turn_labels)

        if len(input_ids) >= max_seq_len:
            input_ids = input_ids[:max_seq_len]
            labels = labels[:max_seq_len]
            break

    return input_ids, labels


class ChatSFTDataset(Dataset[dict[str, list[int]]]):
    def __init__(
        self,
        records: Sequence[Sequence[dict[str, str]]],
        tokenizer: ChatTokenizer,
        max_seq_len: int,
    ) -> None:
        self.samples: list[dict[str, list[int]]] = []
        for msgs in records:
            ids, lbls = build_chatml_example(msgs, tokenizer, max_seq_len)
            # 至少包含 1 个可预测的助手 token（注意 shift 后从 index 1 开始生效）
            if len(ids) >= 2 and any(x != IGNORE_INDEX for x in lbls[1:]):
                self.samples.append({"input_ids": ids, "labels": lbls})

    def __len__(self) -> int:
        return len(self.samples)

    def __getitem__(self, idx: int) -> dict[str, list[int]]:
        return self.samples[idx]


def make_collate_fn(pad_token_id: int):
    """按当前 batch 的最大长度做右填充，padding 位置 attention_mask=0 且 label=-100。"""

    def collate(batch: Sequence[dict[str, list[int]]]) -> dict[str, torch.Tensor]:
        max_len = max(len(item["input_ids"]) for item in batch)
        input_ids = torch.full((len(batch), max_len), pad_token_id, dtype=torch.long)
        labels = torch.full((len(batch), max_len), IGNORE_INDEX, dtype=torch.long)
        attention_mask = torch.zeros((len(batch), max_len), dtype=torch.long)

        for i, item in enumerate(batch):
            seq_len = len(item["input_ids"])
            input_ids[i, :seq_len] = torch.tensor(item["input_ids"], dtype=torch.long)
            labels[i, :seq_len] = torch.tensor(item["labels"], dtype=torch.long)
            attention_mask[i, :seq_len] = 1

        return {
            "input_ids": input_ids,
            "labels": labels,
            "attention_mask": attention_mask,
        }

    return collate


def compute_sft_loss_sum(
    logits: torch.Tensor,
    labels: torch.Tensor,
) -> tuple[torch.Tensor, int]:
    """
    执行严格的因果移位，返回 (有效 token 的 loss 总和, 有效 token 数量)。
    """
    shift_logits = logits[:, :-1, :].contiguous()
    shift_labels = labels[:, 1:].contiguous()
    valid_tokens = int((shift_labels != IGNORE_INDEX).sum().item())
    if valid_tokens == 0:
        return shift_logits.sum() * 0.0, 0

    loss_sum = F.cross_entropy(
        shift_logits.view(-1, shift_logits.size(-1)),
        shift_labels.view(-1),
        ignore_index=IGNORE_INDEX,
        reduction="sum",
    )
    return loss_sum, valid_tokens


def get_cosine_lr(step: int, total_steps: int, cfg: SFTConfig) -> float:
    warmup_steps = max(1, int(total_steps * cfg.warmup_ratio))
    if step < warmup_steps:
        return cfg.lr * (step + 1) / warmup_steps
    progress = (step - warmup_steps) / max(1, total_steps - warmup_steps)
    progress = min(max(progress, 0.0), 1.0)
    cosine = 0.5 * (1.0 + math.cos(math.pi * progress))
    return cfg.lr * (cfg.min_lr_ratio + (1.0 - cfg.min_lr_ratio) * cosine)


@torch.no_grad()
def evaluate_sft(
    model: nn.Module,
    val_loader: DataLoader,
    device: str,
) -> float:
    model.eval()
    total_loss = 0.0
    total_tokens = 0

    for batch in val_loader:
        input_ids = batch["input_ids"].to(device)
        labels = batch["labels"].to(device)
        attention_mask = batch["attention_mask"].to(device)

        outputs = model(input_ids=input_ids, attention_mask=attention_mask)
        logits = outputs.logits if hasattr(outputs, "logits") else outputs
        loss_sum, valid = compute_sft_loss_sum(logits, labels)
        total_loss += float(loss_sum.item())
        total_tokens += valid

    model.train()
    return total_loss / max(1, total_tokens)


def train_sft(
    model: nn.Module,
    train_loader: DataLoader,
    val_loader: DataLoader,
    cfg: SFTConfig,
) -> dict[str, float]:
    """
    带精确 token 加权梯度累积、余弦退火、梯度裁剪与验证早停的 SFT 训练循环。
    """
    model.to(cfg.device)
    model.train()

    decay_params = [p for n, p in model.named_parameters() if p.requires_grad and p.ndim >= 2]
    no_decay_params = [p for n, p in model.named_parameters() if p.requires_grad and p.ndim < 2]
    optimizer = torch.optim.AdamW(
        [
            {"params": decay_params, "weight_decay": cfg.weight_decay},
            {"params": no_decay_params, "weight_decay": 0.0},
        ],
        lr=cfg.lr,
        betas=(0.9, 0.95),
        eps=1e-8,
    )

    steps_per_epoch = max(1, math.ceil(len(train_loader) / cfg.grad_accum_steps))
    total_steps = steps_per_epoch * cfg.epochs
    global_step = 0
    best_val_loss = float("inf")
    best_state: dict[str, torch.Tensor] | None = None

    for epoch in range(1, cfg.epochs + 1):
        optimizer.zero_grad(set_to_none=True)
        accum_batches: list[dict[str, torch.Tensor]] = []

        for step_idx, batch in enumerate(train_loader, start=1):
            accum_batches.append(batch)
            is_flush = (step_idx % cfg.grad_accum_steps == 0) or (step_idx == len(train_loader))
            if not is_flush:
                continue

            # 预统计整个累积窗口的有效 token 数，确保短回复与长回复权重准确
            window_tokens = sum(
                int((b["labels"][:, 1:] != IGNORE_INDEX).sum().item()) for b in accum_batches
            )
            window_tokens = max(1, window_tokens)
            window_loss_val = 0.0

            for mb in accum_batches:
                input_ids = mb["input_ids"].to(cfg.device)
                labels = mb["labels"].to(cfg.device)
                attention_mask = mb["attention_mask"].to(cfg.device)

                outputs = model(input_ids=input_ids, attention_mask=attention_mask)
                logits = outputs.logits if hasattr(outputs, "logits") else outputs
                loss_sum, _ = compute_sft_loss_sum(logits, labels)
                scaled_loss = loss_sum / window_tokens
                scaled_loss.backward()
                window_loss_val += float(scaled_loss.item())

            lr_now = get_cosine_lr(global_step, total_steps, cfg)
            for group in optimizer.param_groups:
                group["lr"] = lr_now

            torch.nn.utils.clip_grad_norm_(model.parameters(), cfg.max_grad_norm)
            optimizer.step()
            optimizer.zero_grad(set_to_none=True)
            accum_batches.clear()
            global_step += 1

            if global_step % 10 == 0 or global_step == total_steps:
                print(
                    f"[epoch {epoch}/{cfg.epochs}] step {global_step}/{total_steps} "
                    f"lr={lr_now:.2e} train_loss={window_loss_val:.4f}"
                )

        val_loss = evaluate_sft(model, val_loader, cfg.device)
        print(f"--- epoch {epoch} val_loss={val_loss:.4f} (best={best_val_loss:.4f}) ---")
        if val_loss < best_val_loss:
            best_val_loss = val_loss
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}

    if best_state is not None:
        model.load_state_dict(best_state)
    return {"best_val_loss": best_val_loss, "global_steps": float(global_step)}
```

这段代码里还有一个工程上很值得留意的小细节：在 `optimizer` 的参数分组里，我们把 `p.ndim >= 2` 的权重矩阵放进 `weight_decay` 组，而把一维的偏置项和 RMSNorm/LayerNorm 缩放系数放进 `weight_decay=0.0` 组。对归一化层的缩放参数做权重衰减会持续压扁每一层的输出方差，这在低学习率的 SFT 阶段同样会无谓地扰动残差流尺度。

---

## 动手练习

1. **手检掩码对齐**：找一段两轮的中文多轮对话，调用 `build_chatml_example` 生成 `(input_ids, labels)`。编写一个 5 行断言脚本：打印所有 `labels[1:] != -100` 的 token 文本，逐字核对第一轮和第二轮是否都精确地从助手正文首词开始、以 `` `<|im_end|>` `` 结束，且中间的 `user` 提问没有漏出一个 token。
2. **验证漏掩终止符的后果**：复制一份 `build_chatml_example`，把 `end_ids` 中的 `[im_end]` 也改成 `IGNORE_INDEX`。在一个玩具小模型上各自训练 200 步，观察推理生成时两者的停止行为差异。
3. **验证梯度累积加权**：构造一个只有 2 条样本的 batch（一条助手回复 5 个 token，另一条回复 50 个 token）。分别用“batch_size=2 一次反传”、“`grad_accum_steps=2` 先均值再平均”以及本文的“按 `window_tokens` 加权”算出某个线性层的梯度，对比三种实现之间的 L2 误差。
