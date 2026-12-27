"""监督微调（SFT）管线：ChatML 对话模板、提示词掩码（``ignore_index=-100``）与最小训练循环。

核心要点：
1. ``format_chat_ml`` 将多轮对话消息列表格式化为统一的 ChatML 字符串，同时精确记录
   每段助手（assistant）回复在完整文本中的字符起止范围，方便后续对齐 token 掩码。
2. ``build_sft_batch`` 使用分词器逐段编码，仅对 assistant 回复 token（含结束标记）
   保留真实标签，将 system/user 提示词及填充位统一设为 ``ignore_index=-100``，
   确保反向传播梯度只来自模型需要学会生成的回答部分。
3. ``run_sft_steps`` 在真实 PyTorch 模型（兼容 ``MiniDeepSeekV4`` 的 ``(logits, mtp_logits)``
   输出以及普通仅返回 ``logits`` 的模型）上执行若干步因果移位交叉熵更新。
"""

from __future__ import annotations

from typing import Any, Mapping, Sequence

import torch
import torch.nn as nn
import torch.nn.functional as F

IM_START = "<|im_start|>"
IM_END = "<|im_end|>"
IGNORE_INDEX = -100


def format_chat_ml(messages: Sequence[Mapping[str, str]]) -> dict[str, Any]:
    """将对话消息列表格式化为 ChatML 文本，并返回 assistant 区域的字符掩码范围。

    格式示例::

        <|im_start|>system
        You are helpful.<|im_end|>
        <|im_start|>user
        1+1=?<|im_end|>
        <|im_start|>assistant
        2<|im_end|>

    Args:
        messages: 形如 ``[{"role": "user", "content": "..."}, {"role": "assistant", "content": "..."}]``
            的对话列表。

    Returns:
        包含以下字段的字典：
        - ``text``: 完整的 ChatML 拼接字符串。
        - ``prompt``: 最后一个 assistant 回复之前的全部上下文（若无 assistant 则为全文）。
        - ``assistant_spans``: 所有 assistant 回复正文（含 ``<|im_end|>``）在 ``text`` 中的
          ``(start_char, end_char)`` 列表（左闭右开）。
        - ``assistant_span``: 若存在 assistant 消息，则为首段/末段汇总的
          ``(first_start, last_end)``；否则为 ``(len(text), len(text))``。
        - ``segments``: 供分词器逐段无歧义构建掩码的 ``(segment_text, is_assistant)`` 列表。
    """
    parts: list[str] = []
    segments: list[tuple[str, bool]] = []
    assistant_spans: list[tuple[int, int]] = []
    cursor = 0
    last_assistant_header_end: int | None = None

    for msg in messages:
        role = msg.get("role", "user").strip()
        content = msg.get("content", "")
        header = f"{IM_START}{role}\n"
        body = f"{content}{IM_END}\n"

        parts.append(header)
        segments.append((header, False))
        cursor += len(header)

        if role == "assistant":
            start = cursor
            parts.append(body)
            segments.append((body, True))
            cursor += len(body)
            # span 覆盖 assistant 正文与 <|im_end|> 标记（不含末尾可选换行也可）
            assistant_spans.append((start, cursor))
            last_assistant_header_end = start
        else:
            parts.append(body)
            segments.append((body, False))
            cursor += len(body)

    full_text = "".join(parts)
    if last_assistant_header_end is not None:
        prompt_text = full_text[:last_assistant_header_end]
        span = (assistant_spans[0][0], assistant_spans[-1][1])
    else:
        prompt_text = full_text
        span = (len(full_text), len(full_text))

    return {
        "text": full_text,
        "prompt": prompt_text,
        "assistant_spans": assistant_spans,
        "assistant_span": span,
        "segments": segments,
    }


def _extract_messages(example: Any) -> Sequence[Mapping[str, str]]:
    """兼容直接传入消息列表或 ``{"messages": [...]}`` 字典。"""
    if isinstance(example, Mapping):
        if "messages" in example:
            return example["messages"]
        if "prompt" in example and "response" in example:
            return [
                {"role": "user", "content": str(example["prompt"])},
                {"role": "assistant", "content": str(example["response"])},
            ]
        raise ValueError(f"无法识别的 SFT 样本字段: {list(example.keys())}")
    return example


def build_sft_batch(
    tokenizer: Any,
    examples: Sequence[Any],
    seq_len: int,
    pad_token_id: int = 0,
    ignore_index: int = IGNORE_INDEX,
) -> tuple[torch.Tensor, torch.Tensor]:
    """构建带提示词掩码的 SFT 批次张量 ``(input_ids, labels)``。

    处理策略：
    - 通过 ``format_chat_ml`` 得到 ``segments``，逐段调用 ``tokenizer.encode``，
      确保 prompt 与 assistant 边界清晰、无跨边界掩码漂移。
    - prompt 位置及右侧 padding 位置的 ``labels`` 均设为 ``ignore_index``（默认 ``-100``）。
    - 仅 assistant 回复 token 的 ``labels`` 保留对应 token ID。

    Returns:
        ``(input_ids, labels)``，形状均为 ``(batch_size, seq_len)``，dtype ``torch.long``。
    """
    if seq_len <= 0:
        raise ValueError(f"seq_len 必须为正整数，当前为 {seq_len}")
    if not examples:
        raise ValueError("examples 不能为空")

    batch_inputs: list[list[int]] = []
    batch_labels: list[list[int]] = []

    for ex in examples:
        messages = _extract_messages(ex)
        formatted = format_chat_ml(messages)
        tokens: list[int] = []
        labels: list[int] = []

        for seg_text, is_assistant in formatted["segments"]:
            seg_ids = list(tokenizer.encode(seg_text))
            tokens.extend(seg_ids)
            if is_assistant:
                labels.extend(seg_ids)
            else:
                labels.extend([ignore_index] * len(seg_ids))

        # 截断或右侧填充至固定 seq_len
        if len(tokens) > seq_len:
            tokens = tokens[:seq_len]
            labels = labels[:seq_len]
        else:
            pad_len = seq_len - len(tokens)
            tokens.extend([pad_token_id] * pad_len)
            labels.extend([ignore_index] * pad_len)

        batch_inputs.append(tokens)
        batch_labels.append(labels)

    input_ids = torch.tensor(batch_inputs, dtype=torch.long)
    label_tensor = torch.tensor(batch_labels, dtype=torch.long)
    return input_ids, label_tensor


def _extract_logits(model_out: Any) -> torch.Tensor:
    """兼容返回 ``(logits, mtp_logits)`` 的 ``MiniDeepSeekV4`` 与仅返回 ``logits`` 的模型。"""
    if isinstance(model_out, tuple):
        return model_out[0]
    return model_out


def run_sft_steps(
    model: nn.Module,
    input_ids: torch.Tensor,
    labels: torch.Tensor,
    steps: int = 15,
    lr: float = 2e-3,
    ignore_index: int = IGNORE_INDEX,
) -> dict[str, Any]:
    """在给定 SFT 批次上执行真实 PyTorch 梯度下降训练，并记录损失轨迹。

    使用标准的因果语言模型右移对齐：位置 ``t`` 的 ``logits`` 预测 ``labels[:, t + 1]``，
    且 ``ignore_index=-100`` 的提示词与填充位置不计入损失。
    """
    if steps <= 0:
        raise ValueError(f"steps 必须为正整数，当前为 {steps}")
    if int((labels[:, 1:] != ignore_index).sum().item()) == 0:
        raise ValueError("移位后的 labels 全为 ignore_index，请增大 seq_len 或检查样本中的 assistant 回复")

    device = next(model.parameters()).device
    input_ids = input_ids.to(device)
    labels = labels.to(device)

    trainable_params = [p for p in model.parameters() if p.requires_grad]
    if not trainable_params:
        raise ValueError("模型没有任何可训练参数（requires_grad=True）")

    optimizer = torch.optim.AdamW(trainable_params, lr=lr)
    model.train()
    losses: list[float] = []

    for _ in range(steps):
        optimizer.zero_grad(set_to_none=True)
        logits = _extract_logits(model(input_ids))  # (B, T, V)
        # 因果移位：用 t 位置的 logits 预测 t+1 位置的 label
        shift_logits = logits[:, :-1, :].contiguous()
        shift_labels = labels[:, 1:].contiguous()
        loss = F.cross_entropy(
            shift_logits.view(-1, shift_logits.size(-1)),
            shift_labels.view(-1),
            ignore_index=ignore_index,
        )
        loss.backward()
        optimizer.step()
        losses.append(float(loss.item()))

    return {
        "initial_loss": losses[0],
        "final_loss": losses[-1],
        "losses": losses,
    }


__all__ = [
    "IM_START",
    "IM_END",
    "IGNORE_INDEX",
    "format_chat_ml",
    "build_sft_batch",
    "run_sft_steps",
]
