# 06. KV Cache、量化推理与 OpenAI 兼容 SSE 本地服务

训练好的 `.pt` 权重躺在硬盘上只是静态参数；要让人类或者 `my-dsh` 这样的智能体框架真正用起来，还需要一套完整的**推理与服务层**。如果你直接把训练时的 `forward` 套一个 `for` 循环去逐字生成，很快就会发现两个刺眼的事实：第一，生成的句子越长，速度越慢得像爬；第二，终端里要干等几十秒才能一次性吐出整段话。

这一章我们把大语言模型推理的性能账算清楚：先拆开 **Prefill（计算受限）** 与 **Decode（显存带宽受限）** 的物理本质，理解 **KV Cache、PagedAttention 与 FlashMLA** 为什么能拯救长上下文；再推导 **Temperature、Top-K、Top-P 与重复惩罚（Repetition Penalty）** 四套采样机制；然后亲手写出 **INT8 对称逐通道权重量化（Symmetric Per-Channel Quantization）**；最后搭建一个真正的本地 **OpenAI 兼容 HTTP SSE 流式服务（`inference.py`）**，让 `my-dsh` 无需改动任何协议代码就能直接调用我们自训的模型。

![KV Cache 显存账、PagedAttention 分页与 FlashMLA 示意图](/images/v3-kv-cache-paged-attn.svg)

---

## 一、Prefill vs Decode：推理世界的两副面孔

自回归生成一段回复天然分成两个物理瓶颈截然不同的阶段。

### 1.1 Prefill（预填充）：算力受限（Compute-Bound）

用户一次性发来一段 2,000 词元的提示词（Prompt）。模型需要并行计算出这 2,000 个词元在每一层的隐藏状态和对应的键/值向量（K/V）。此时矩阵乘法的批维度足够大（`2000`），GPU 把全部权重从 HBM 读进片上 SRAM 一次，就能被这 2,000 个词元共享复用——**算术强度（Arithmetic Intensity，FLOPs / 字节）极高**，瓶颈卡在 Tensor Core 的浮点算力上，这叫 **Compute-Bound（计算受限）**。反映到用户体验上，Prefill 决定了**首字延迟（TTFT, Time To First Token）**。

### 1.2 Decode（逐词解码）：显存带宽受限（Memory-Bandwidth-Bound）

提示词消化完之后，模型开始一个词元一个词元往外蹦。每次前向输入只有 **1 个新词元**（或并发批处理下的少数几个），但为了算这 1 个词元，GPU 依然要把**整套模型权重（以及此前全部历史的 KV Cache）**从 HBM 完整读一遍。算术强度瞬间暴跌几十倍，Tensor Core 绝大多数时间都在百无聊赖地等数据搬运——这叫 **Memory-Bandwidth-Bound（显存带宽受限）**。它决定了**词元间隔延迟（TPOT / ITL, Inter-Token Latency）**。

### 1.3 先算三个数字：KV Cache 显存账本

如果不缓存历史 K/V，每次生成第 `t` 个词元都要把前 `t - 1` 个词元重新算一遍，总时间复杂度是 $O(T^2)$。引入 **KV Cache** 后，历史 K/V 直接存在显存里供后续注意力读取，复杂度降为 $O(T)$，但代价是**显存占用随上下文长度线性暴涨**。

拿三个具体数字算一次账。假设一个采用传统 MHA 的模型：
- 层数 `L = 32`
- KV 维度 `d_kv = 4096`（`n_kv_heads * head_dim`）
- 精度为 BF16（每元素 `2` 字节）

那么**仅仅 1 个词元**对应的 KV Cache 占用就是：
- 每层 K + V：`2 * 4096 * 2 = 16,384` 字节（16 KB）
- 全部 32 层：`32 * 16 KB = 512 KB / token`

推广到通用公式，批量大小 $B$、序列长度 $S$ 下的标准 MHA KV Cache 显存总字节数为：

$$
\text{Bytes}_{\text{MHA}} = B \cdot S \cdot L \cdot 2 \cdot n_{\text{kv}} \cdot d_h \cdot b
$$

如果并发 $B = 8$、上下文长度 $S = 32{,}768$（32K），光 KV Cache 就会吃掉 `8 * 32768 * 512 KB = 128 GB` 显存，比模型权重本身还大！

### 1.4 PagedAttention 与 FlashMLA 的直觉

面对越来越庞大的 KV Cache，推理引擎发展出了两道互补的防线：

1. **PagedAttention（空间管理层面的革新）**：早期推理服务为每个请求提前在显存里**连续预分配** `max_seq_len` 大小的 KV 缓冲区。如果用户只问了 50 个词就结束，剩下 4000 个槽位全被白白浪费，内存碎片率常常高达 60% 以上。PagedAttention 直接借用了操作系统的**虚拟内存分页（Virtual Memory Paging）**思想：把物理 KV 显存切成固定大小的小块（Block，例如每块存 16 个词元），每个请求维护一张轻量“**页表（Block Table）**”，按需动态申请非连续的物理块。更妙的是，多个请求如果共享同一段系统提示词（System Prompt），它们的页表可以直接**指向同一组只读物理块（Prefix Caching / Copy-on-Write）**，显存利用率直接逼近 96% 以上。
2. **FlashMLA（算子与表示层面的革新）**：传统 MHA 之所以撑爆显存，是因为每个词元要存庞大的 K 和 V 向量。DeepSeek 提出的 **MLA（Multi-head Latent Attention）** 只缓存低秩压缩后的潜在向量 $\mathbf{c}_t^{KV}$ 和解耦的 RoPE 键向量 $\mathbf{k}_t^R$（例如总维度 `512 + 64 = 576`）。相比前面 `2 * 4096 = 8192` 的标准 MHA，单词元 KV Cache 直接缩小超过 **14 倍**。而 **FlashMLA** 是专门为 Hopper GPU 打造的变长解码注意力内核：它把矩阵上投影吸收（Weight Absorption）直接融合进片上计算，结合分页 KV 缓存布局与双缓冲异步拷贝（TMA），在 Decode 阶段把 HBM 带宽利用率推到接近物理极限。

---

## 二、采样策略：从 Logits 到最终词元

模型最后一层输出的是未归一化的打分向量 $\mathbf{z} \in \mathbb{R}^{V}$（logits）。如何从这几万个候选分数里挑出下一个词元，直接决定输出是严谨稳定还是发散胡说。

### 2.1 先算三个数字：Temperature、Top-K、Top-P 与重复惩罚

假设词表只有 3 个候选词 `["北京", "上海", "苹果"]`，当前模型输出的原始 logits 是 `z = [3.0, 2.0, 0.5]`。

1. **重复惩罚（Repetition Penalty）**：如果 `"北京"` 刚刚已经在上下文中出现过，为了避免模型陷入复读机死循环，对已出现过的词元施加惩罚系数 $\theta_{\text{rep}} = 1.2$：**正 logit 除以系数，负 logit 乘以系数**。这里 `3.0 > 0`，所以变为 `3.0 / 1.2 = 2.5`，新的 logits 变成 `[2.5, 2.0, 0.5]`。
2. **温度缩放（Temperature）**：将 logits 除以温度 $\tau > 0$。当 $\tau = 0.5$（低温，更确定）时，缩放后变成 `[5.0, 4.0, 1.0]`，差距被拉大，softmax 后 `"北京"` 概率压倒性提高；当 $\tau = 2.0$（高温，更随机）时，缩放后变成 `[1.25, 1.0, 0.25]`，三个词的概率变得平坦。当 $\tau \to 0$ 时退化为贪心解码（Greedy / `argmax`）。
3. **Top-K 截断**：只保留得分最高的 $K$ 个候选，其余全部置为 $-\infty$。若 `K = 2`，则只留下 `"北京"` 和 `"上海"`，`"苹果"` 的概率彻底归零。
4. **Top-P（核采样 / Nucleus Sampling）**：把候选按概率从高到低排序，依次累加，只保留**累计概率刚超过阈值 $p$** 的最小集合。假如 softmax 后概率是 `[0.65, 0.28, 0.07]`，设 `p = 0.85`：第一个词 `0.65 < 0.85` 继续加；加上第二个词 `0.65 + 0.28 = 0.93 >= 0.85` 停止。因此只保留前两个词并重新归一化为 `[0.699, 0.301]`。

推广到通用数学形式：

$$
z'_i = \begin{cases} z_i / \theta_{\text{rep}}, & i \in \mathcal{S}_{\text{seen}} \text{ and } z_i > 0 \\ z_i \cdot \theta_{\text{rep}}, & i \in \mathcal{S}_{\text{seen}} \text{ and } z_i \le 0 \\ z_i, & \text{otherwise} \end{cases}
$$

$$
p_i = \frac{\exp(z'_i / \tau)}{\sum_{j \in \mathcal{V}_{\text{kept}}} \exp(z'_j / \tau)}
$$

在工程顺序上，通常依次执行：**Repetition Penalty → Temperature 缩放 → Top-K → Top-P → 多项式采样（`torch.multinomial`）**。特别提醒一个常见边界坑：当执行 Top-P 过滤时，**必须保证概率最高的那第 1 个词元永远被保留**，防止阈值极小（比如 `p = 0.01`）且首词概率为 `0.5` 时把所有候选都误删成全 $-\infty$，导致 `NaN` 崩溃。

---

## 三、INT8 对称逐通道权重量化

前面说过，Decode 阶段是典型的**显存带宽受限**。只要把权重从 BF16/FP16（2 字节/参数）压缩到 **INT8（1 字节/参数）**，在推理期理论搬运字节数就立刻减半，显存占用也直接腰斩——同时几乎不需要重新训练（PTQ, Post-Training Quantization）。

### 3.1 先算三个数字：逐通道（Per-Channel）对称量化

对于线性层权重矩阵 $\mathbf{W} \in \mathbb{R}^{O \times I}$，每一行对应一个输出通道。不同输出通道的数值尺度可能相差数十倍，因此按**输出通道（每行）独立计算缩放因子**，远比整张矩阵共享一个缩放因子精准。

拿一个输出通道的 3 个具体权重走一遍：`w = [1.27, -0.635, 0.0]`。
- 该通道绝对最大值：`amax = max(|1.27|, |-0.635|, |0.0|) = 1.27`
- 对称 INT8 的正上限是 `127`，因此缩放因子：`scale = 1.27 / 127 = 0.01`
- 量化并四舍五入钳位到 `[-127, 127]`：
  - `q = [round(1.27/0.01), round(-0.635/0.01), 0] = [127, -64, 0]`（`int8` 整数）
- 反量化还原：`w_hat = q * scale = [1.27, -0.64, 0.0]`，最大误差只有 `0.005`。

通用公式为：

$$
s_o = \frac{\max_{i=1}^{I} |W_{o,i}|}{127}, \qquad Q_{o,i} = \operatorname{clamp}\!\left(\operatorname{round}\!\left(\frac{W_{o,i}}{s_o}\right),\; -127,\; 127\right), \qquad \tilde{W}_{o,i} = s_o \cdot Q_{o,i}
$$

注意如果某个通道全为 0，需要把除数保护为 `eps = 1e-8`，避免除以零产生 `NaN`。在 PyTorch 部署里，可以用自定义 `Int8Linear` 模块只存 `q_weight (int8)` 和 `scales (float32)`，在计算时按需反量化（W8A16 路径），就能直接体验权重量化减半显存的效果。

---

## 四、打造 OpenAI 兼容的本地 HTTP SSE 服务（`inference.py`）

现在把采样器、量化权重和流式输出组装成一个真实的 HTTP 服务。只要它严格遵守 OpenAI `/v1/chat/completions` 的请求与 **Server-Sent Events (SSE)** 响应格式，**`my-dsh` 不需要改一行客户端代码，只要把 `baseURL` 指向 `http://127.0.0.1:8000/v1`，就能直接驱动你亲手训练的模型。**

![OpenAI 兼容本地 HTTP SSE 流式服务与 my-dsh 对接示意图](/images/v3-openai-sse-serving.svg)

OpenAI SSE 流式响应的线路协议非常简洁，每一帧都是以 `data: ` 开头、`\n\n` 结尾的 UTF-8 文本：
- 普通文本增量帧：
  `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"你"},"finish_reason":null}]}\n\n`
- 结束帧：
  `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n`
- 流终结哨兵（**绝对不能漏掉！**）：
  `data: [DONE]\n\n`

下面是零第三方 Web 框架依赖（直接用 Python 标准库 `http.server`）的完整可执行实现，内置 `Int8Linear`、四合一采样器以及兼容流式/非流式双模式的 `/v1/chat/completions` 端点：

```python
import json
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, Iterator
import torch
import torch.nn as nn
import torch.nn.functional as F


class Int8Linear(nn.Module):
    """对称逐通道 INT8 权重量化线性层（W8A16 反量化推理）。"""

    def __init__(self, q_weight: torch.Tensor, scales: torch.Tensor, bias: torch.Tensor | None = None):
        super().__init__()
        self.register_buffer("q_weight", q_weight.to(torch.int8))
        self.register_buffer("scales", scales.to(torch.float32))
        if bias is not None:
            self.register_buffer("bias", bias.clone())
        else:
            self.bias = None

    @classmethod
    def from_float(cls, linear: nn.Linear) -> "Int8Linear":
        w = linear.weight.detach().float()
        amax = w.abs().amax(dim=1, keepdim=True).clamp_min(1e-8)
        scales = amax / 127.0
        q_weight = torch.clamp(torch.round(w / scales), -127, 127).to(torch.int8)
        bias = linear.bias.detach().clone() if linear.bias is not None else None
        return cls(q_weight, scales.squeeze(1), bias)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        w = self.q_weight.to(x.dtype) * self.scales.to(x.dtype).unsqueeze(1)
        return F.linear(x, w, self.bias.to(x.dtype) if self.bias is not None else None)


def quantize_model_int8(model: nn.Module, skip_names: tuple[str, ...] = ("lm_head",)) -> nn.Module:
    for name, child in list(model.named_children()):
        if isinstance(child, nn.Linear) and name not in skip_names:
            setattr(model, name, Int8Linear.from_float(child))
        else:
            quantize_model_int8(child, skip_names=skip_names)
    return model


def sample_next_token(
    logits: torch.Tensor,
    seen_token_ids: list[int] | None = None,
    temperature: float = 0.8,
    top_k: int = 0,
    top_p: float = 1.0,
    repetition_penalty: float = 1.0,
) -> int:
    scores = logits.float().clone()

    # 1. 重复惩罚：正分除、负分乘
    if seen_token_ids and repetition_penalty != 1.0:
        for tid in set(seen_token_ids):
            if 0 <= tid < scores.numel():
                if scores[tid] > 0:
                    scores[tid] = scores[tid] / repetition_penalty
                else:
                    scores[tid] = scores[tid] * repetition_penalty

    # 2. 低温近似贪心解码
    if temperature <= 1e-5:
        return int(torch.argmax(scores).item())

    scores = scores / temperature

    # 3. Top-K 截断
    if top_k > 0 and top_k < scores.numel():
        threshold = torch.topk(scores, top_k).values[-1]
        scores[scores < threshold] = float("-inf")

    # 4. Top-P（核采样），强制保留第 1 个词元防止全屏蔽
    if 0.0 < top_p < 1.0:
        sorted_scores, sorted_idx = torch.sort(scores, descending=True)
        probs = torch.softmax(sorted_scores, dim=-1)
        cum_probs = torch.cumsum(probs, dim=-1)
        remove_mask = cum_probs > top_p
        remove_mask[1:] = remove_mask[:-1].clone()
        remove_mask[0] = False
        sorted_scores[remove_mask] = float("-inf")
        scores = torch.full_like(scores, float("-inf"))
        scores.scatter_(0, sorted_idx, sorted_scores)

    probs = torch.softmax(scores, dim=-1)
    return int(torch.multinomial(probs, num_samples=1).item())


def make_sse_chunk(completion_id: str, model_name: str, content: str | None, finish_reason: str | None = None) -> bytes:
    delta = {} if content is None else {"content": content}
    payload = {
        "id": completion_id,
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": model_name,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
    }
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")


def create_server(
    host: str,
    port: int,
    model_name: str,
    stream_generate_fn: Callable[[list[dict], dict], Iterator[str]],
) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            pass

        def do_GET(self) -> None:
            if self.path == "/v1/models":
                body = json.dumps({
                    "object": "list",
                    "data": [{"id": model_name, "object": "model", "owned_by": "local"}],
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:
            if self.path != "/v1/chat/completions":
                self.send_response(404)
                self.end_headers()
                return

            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length)
            try:
                req = json.loads(raw_body.decode("utf-8"))
            except json.JSONDecodeError:
                self.send_response(400)
                self.end_headers()
                return

            messages = req.get("messages", [])
            stream = bool(req.get("stream", False))
            opts = {
                "temperature": float(req.get("temperature", 0.8)),
                "top_k": int(req.get("top_k", 40)),
                "top_p": float(req.get("top_p", 0.95)),
                "repetition_penalty": float(req.get("repetition_penalty", 1.0)),
                "max_tokens": int(req.get("max_tokens", 128)),
            }
            cid = f"chatcmpl-{uuid.uuid4().hex[:12]}"

            if not stream:
                full_text = "".join(stream_generate_fn(messages, opts))
                body = json.dumps({
                    "id": cid,
                    "object": "chat.completion",
                    "created": int(time.time()),
                    "model": model_name,
                    "choices": [{
                        "index": 0,
                        "message": {"role": "assistant", "content": full_text},
                        "finish_reason": "stop",
                    }],
                }, ensure_ascii=False).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            # SSE 流式响应：必须禁用缓冲并逐帧 flush
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()

            try:
                for token_text in stream_generate_fn(messages, opts):
                    chunk = make_sse_chunk(cid, model_name, token_text, finish_reason=None)
                    self.wfile.write(chunk)
                    self.wfile.flush()
                self.wfile.write(make_sse_chunk(cid, model_name, None, finish_reason="stop"))
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                # 客户端主动中断（例如 AbortController 取消）时安静退出
                return

    return ThreadingHTTPServer((host, port), Handler)
```

把上面这段服务跑在本地后，你可以立刻用 `curl` 验证流式吐字与协议兼容性：

```bash
curl -N http://127.0.0.1:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"mini-deepseek","stream":true,"messages":[{"role":"user","content":"你好"}]}'
```

在服务端实现里有两个容易忽略但线上极其关键的细节：
- **必须逐帧 `self.wfile.flush()`**，否则操作系统内核或 Python IO 缓冲区会把很多小词元攒成一大块再一次性发出，前端就完全看不到打字机流式效果；
- **优雅捕获 `BrokenPipeError` 与 `ConnectionResetError`**：用户点下“停止生成”按钮时，客户端（如 `my-dsh` 的 `AbortController`）会直接断开 TCP 连接，服务端只需安静停止当前生成循环即可，不要把栈回溯当成服务器崩溃日志刷屏。

---

## 动手练习

1. **计算 KV Cache 显存账本**：写一个小函数，输入 `(batch, seq_len, n_layers, n_kv_heads, head_dim, bytes_per_elem)`，分别对比 Llama-3 8B 风格（`L=32, n_kv=8, d_h=128`）与 MLA 压缩风格（`L=61, latent=512, rope=64`）在 `seq_len = 8192, 32768, 131072` 下的 BF16 KV Cache 显存占用（GB）。
2. **验证采样边界行为**：针对 logits `[3.0, 2.0, -1.0, -5.0]`，分别测试（a）`temperature = 0.0` 是否永远返回下标 `0`；（b）`top_p = 0.05` 时是否仍保留最大概率项而不产生 `NaN`；（c）`seen_token_ids = [0, 2]` 且 `repetition_penalty = 1.5` 时，检查正值 `3.0` 是否变为 `2.0`、负值 `-1.0` 是否变为 `-1.5`。
3. **测试 `Int8Linear` 压缩与保真度**：创建一个 `nn.Linear(256, 512)` 并用 `Int8Linear.from_float` 转换。打印原始 `weight.nbytes` 与量化后 `q_weight.nbytes + scales.nbytes` 的比值，并对比随机输入 `x = torch.randn(4, 256)` 经过前后两层输出的平均绝对误差与余弦相似度。
4. **用 `curl -N` 联调 SSE 协议**：用 `create_server` 启动一个测试服务，在 `stream_generate_fn` 里每隔 `0.05s` `yield` 一个词。用 `curl -N` 确认终端实时逐字输出，并核对最后两帧分别是 `"finish_reason": "stop"` 和 `data: [DONE]`。
