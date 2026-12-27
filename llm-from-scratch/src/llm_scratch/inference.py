"""推理采样、按通道 INT8 权重量化与 OpenAI 兼容 SSE 流式 HTTP 服务。

本模块将训练好的 ``MiniDeepSeekV4`` 与 ``ByteLevelBPE`` 接入真实推理链路：
- ``sample_next_token``：温度缩放 + Top-K + Top-P（Nucleus）核采样。
- ``quantize_linear_int8``：按输出通道对称 INT8 量化与反量化误差报告。
- ``start_openai_sse_server``：基于标准库 ``http.server.ThreadingHTTPServer`` 的
  真实 ``POST /v1/chat/completions`` SSE 流式接口（``text/event-stream``）。
"""

from __future__ import annotations

import json
import threading
import time
import uuid
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import torch
import torch.nn.functional as F


def sample_next_token(
    logits: torch.Tensor,
    temperature: float = 0.8,
    top_k: int = 20,
    top_p: float = 0.9,
) -> int:
    """对单步词表 logits 执行温度缩放、Top-K 与 Top-P 核采样。

    Args:
        logits: 形状 ``(vocab_size,)`` 或 ``(1, vocab_size)`` 的未归一化分数。
        temperature: 温度系数；``<= 0`` 时退化为贪婪 argmax。
        top_k: 仅保留概率最高的 ``k`` 个候选 token；``<= 0`` 表示不启用。
        top_p: 累积概率阈值（nucleus）；保留累积概率刚超过 ``top_p`` 的最小集合。
    Returns:
        采样得到的整数 token ID。
    """
    if logits.ndim == 2 and logits.shape[0] == 1:
        vec = logits[0].detach().float()
    elif logits.ndim == 1:
        vec = logits.detach().float()
    else:
        raise ValueError(f"logits 形状必须为 (V,) 或 (1, V)，当前为 {tuple(logits.shape)}")

    if temperature <= 0.0:
        return int(torch.argmax(vec).item())

    scaled = vec / float(temperature)
    vocab_size = scaled.shape[0]

    # 1) Top-K 过滤
    if top_k is not None and 0 < top_k < vocab_size:
        top_vals, _ = torch.topk(scaled, k=top_k)
        threshold = top_vals[-1]
        scaled = torch.where(scaled < threshold, torch.full_like(scaled, float("-inf")), scaled)

    # 2) Top-P 核采样过滤
    if top_p is not None and 0.0 < top_p < 1.0:
        sorted_logits, sorted_indices = torch.sort(scaled, descending=True)
        sorted_probs = F.softmax(sorted_logits, dim=-1)
        cumulative_probs = torch.cumsum(sorted_probs, dim=-1)
        # 移除累积概率超过 top_p 的尾部 token，但始终至少保留第 1 个最大概率 token
        remove_mask = cumulative_probs > float(top_p)
        remove_mask[1:] = remove_mask[:-1].clone()
        remove_mask[0] = False
        indices_to_remove = sorted_indices[remove_mask]
        scaled = scaled.clone()
        scaled[indices_to_remove] = float("-inf")

    probs = F.softmax(scaled, dim=-1)
    # 采样尽量在 CPU 上执行，避免极少数 MPS float32 多项式边界差异
    token_id = torch.multinomial(probs.cpu(), num_samples=1)
    return int(token_id.item())


def quantize_linear_int8(weight: torch.Tensor) -> dict[str, Any]:
    """按输出通道对称 INT8 量化线性层权重（``[-127, 127]``）。

    Args:
        weight: 二维权重矩阵，形状 ``(out_features, in_features)``。
    Returns:
        包含量化张量 ``q_weight`` (int8)、``scale`` (float32, shape ``(out_features, 1)``)、
        ``dequantized`` (float32)、``mse``、``max_abs_error`` 与 ``compression_ratio`` 的字典。
    """
    if weight.ndim != 2:
        raise ValueError(f"weight 必须是二维矩阵 (out, in)，当前为 {tuple(weight.shape)}")
    w = weight.detach().float()
    max_abs = w.abs().amax(dim=-1, keepdim=True)  # (out_features, 1)
    scale = torch.where(max_abs > 0.0, max_abs / 127.0, torch.ones_like(max_abs))
    q_weight = torch.round(w / scale).clamp(-127, 127).to(torch.int8)
    dequantized = q_weight.float() * scale

    diff = dequantized - w
    mse = float((diff * diff).mean().item())
    max_abs_err = float(diff.abs().max().item())
    orig_bytes = w.numel() * 4  # float32 基线
    quant_bytes = q_weight.numel() * 1 + scale.numel() * 4
    compression_ratio = float(orig_bytes) / float(max(1, quant_bytes))

    return {
        "q_weight": q_weight,
        "scale": scale,
        "dequantized": dequantized,
        "mse": mse,
        "max_abs_error": max_abs_err,
        "compression_ratio": compression_ratio,
    }


@dataclass
class SSEServerHandle:
    """运行中的本地 OpenAI SSE 服务器句柄。"""

    host: str
    port: int
    server: ThreadingHTTPServer
    thread: threading.Thread

    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.port}"

    def close(self) -> None:
        """优雅关闭 HTTP 服务器与后台线程。"""
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3.0)


def start_openai_sse_server(
    model: Any,
    tokenizer: Any,
    host: str = "127.0.0.1",
    port: int = 0,
) -> SSEServerHandle:
    """启动真实 ``ThreadingHTTPServer``，提供 ``POST /v1/chat/completions`` SSE 流式响应。

    当 ``port=0`` 时由操作系统自动分配空闲端口，可通过返回句柄的 ``.port`` 与 ``.url`` 获取。
    """

    class _ChatHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            # 测试与嵌入式调用期间保持静默
            return

        def do_POST(self) -> None:  # noqa: N802
            if self.path.rstrip("/") != "/v1/chat/completions":
                self.send_response(404)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":"not_found"}')
                return

            content_len = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(content_len) if content_len > 0 else b"{}"
            try:
                req = json.loads(raw_body.decode("utf-8"))
            except Exception:
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":"invalid_json"}')
                return

            messages = req.get("messages", [])
            prompt = "".join(str(m.get("content", "")) for m in messages if isinstance(m, dict))
            if not prompt:
                prompt = str(req.get("prompt", "hi"))

            max_tokens = int(req.get("max_tokens", 8))
            temperature = float(req.get("temperature", 0.8))
            top_k = int(req.get("top_k", 20))
            top_p = float(req.get("top_p", 0.9))
            stream = bool(req.get("stream", True))

            device = next(model.parameters()).device
            prompt_ids = tokenizer.encode(prompt) or [0]
            vocab_size = int(getattr(model.config, "vocab_size", 256))
            prompt_ids = [i % vocab_size for i in prompt_ids]
            ctx = torch.tensor([prompt_ids], dtype=torch.long, device=device)

            req_id = f"chatcmpl-{uuid.uuid4().hex[:12]}"
            created = int(time.time())
            model_name = req.get("model", "mini-deepseek-v4")

            if not stream:
                out_ids = model.generate(
                    ctx,
                    max_new_tokens=max_tokens,
                    temperature=temperature,
                    top_k=top_k,
                    top_p=top_p,
                )[0, len(prompt_ids) :].tolist()
                text = tokenizer.decode([i for i in out_ids if i in tokenizer.vocab])
                payload = {
                    "id": req_id,
                    "object": "chat.completion",
                    "created": created,
                    "model": model_name,
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": text},
                            "finish_reason": "stop",
                        }
                    ],
                }
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            # 流式 SSE 输出
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()

            was_training = model.training
            model.eval()
            generated = ctx.clone()
            try:
                with torch.no_grad():
                    for _ in range(max_tokens):
                        window = generated[:, -model.config.max_seq_len :]
                        logits, _ = model(window)
                        next_tok = sample_next_token(
                            logits[0, -1],
                            temperature=temperature,
                            top_k=top_k,
                            top_p=top_p,
                        )
                        next_col = torch.tensor([[next_tok]], dtype=torch.long, device=device)
                        generated = torch.cat((generated, next_col), dim=1)
                        piece = tokenizer.decode([next_tok]) if next_tok in tokenizer.vocab else ""
                        chunk = {
                            "id": req_id,
                            "object": "chat.completion.chunk",
                            "created": created,
                            "model": model_name,
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {"content": piece},
                                    "finish_reason": None,
                                }
                            ],
                        }
                        line = f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n".encode("utf-8")
                        self.wfile.write(line)
                        self.wfile.flush()

                done_chunk = {
                    "id": req_id,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": model_name,
                    "choices": [
                        {
                            "index": 0,
                            "delta": {},
                            "finish_reason": "stop",
                        }
                    ],
                }
                self.wfile.write(
                    f"data: {json.dumps(done_chunk, ensure_ascii=False)}\n\n".encode("utf-8")
                )
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            finally:
                if was_training:
                    model.train()

    server = ThreadingHTTPServer((host, port), _ChatHandler)
    actual_host, actual_port = server.server_address[0], server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return SSEServerHandle(host=actual_host, port=actual_port, server=server, thread=thread)


__all__ = [
    "sample_next_token",
    "quantize_linear_int8",
    "SSEServerHandle",
    "start_openai_sse_server",
]
