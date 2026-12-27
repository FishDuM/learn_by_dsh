# 02 Byte-Level BPE 分词器与流式预训练数据管线

神经网络不会直接阅读汉字或英文字母，它唯一能吃的输入是一串整数下标（token ID），最终吐出的也是下一位置的概率分布。分词器（Tokenizer）和数据管线看上去不如注意力机制那样引人注目，但在真实的预训练工程里，**分词器的压缩率直接决定了模型吞吐上限，而语料清洗与去重的质量直接决定了同等算力下的最终能力**。

这一章我们从三个核心取舍出发，亲手构建一套零崩溃、可往返还原的 Byte-Level BPE 分词器（`bpe.py`），然后顺着原始文本变成训练批次的真实路径，完整走通语料清洗、MinHash 近似去重、Sequence Packing 与基于 `numpy.memmap` 的流式 DataLoader。

---

## 为什么字符级太长、词级词表会爆炸

先把同一段中文文本摆在桌上，比较三种切分粒度。假设句子是“人工智能正在改变软件工程”，一共 12 个汉字：

- **字符级（Character-level）**：按单字切分成 12 个 token；如果换成英文句子 `"Tokenization matters a lot."`，会变成 27 个 token。词表很小（英文 ASCII 只有几十上百个，中文常用字几千个），但序列长度会急剧膨胀。由于标准注意力的计算量与序列长度的平方成正比，序列拉长 4 倍，注意力开销就暴涨 16 倍；更糟糕的是，模型需要花大量容量先学会把单个字母拼成词根。
- **词级（Word-level）**：按空格或词典把整词作为一个 token。序列很短，但英语加上拼写变体、代码标识符、专有名词后，词表动辄膨胀到几十万甚至上百万。后果有两层：一是 Embedding 层和输出投影头（LM Head）的矩阵尺寸为 $V \times d$，会吃掉惊人的显存；二是任何没见过的词（比如新库名、拼错的单词、混合大小写的变量名）都会退化成未知符 `<unk>`，导致信息永久丢失。
- **子词级（Subword，典型代表 BPE）**：折中方案。高频完整词（如 `the`、`函数`）保留为单个 token；低频长词或代码标识符拆成几个有意义的子词碎片（如 `token` + `ization`）；最底层兜底到单字节。词表规模可控在 $32\text{k} \sim 128\text{k}$，既没有 `<unk>`，又保持了较高的压缩率（英文大约 4 字符/token，中文大约 1.5~2 字符/token）。

用三个数字对比词表与压缩率对显存的账：假设隐藏维度 $d = 4096$，采用 FP16（每参数 2 字节）。词表 $V = 32{,}000$ 时，单层 Embedding 参数量为 $32000 \times 4096 \approx 1.31 \times 10^8$，约占 $262\text{ MB}$；若盲目做到词表 $V = 500{,}000$，仅 Embedding 一层就超过 $4\text{ GB}$，还不算等大的输出头和优化器状态。这就是为什么现代开源模型普遍把词表控制在 $64\text{k} \sim 152\text{k}$ 之间。

---

## Byte-Level BPE 与 UTF-8 往返安全

传统 BPE 直接在 Unicode 字符上做合并。一旦遇到冷门 Emoji、罕见生僻字或者夹杂着损坏字节的日志文本，如果训练语料里没见过那个字符，编码时还是会报错或丢成 `<unk>`。

**Byte-Level BPE**（由 GPT-2 推广并沿用至今）把基础词表锚定在 **UTF-8 的 256 个原始字节**（`0..255`）上。不管世界上任何语言的文字、数学符号还是任意二进制片段，在 UTF-8 编码后都是一串范围在 `[0, 255]` 之间的整数。因此：

1. 初始词表大小固定为 256，天然覆盖一切文本，**从构造上消灭 `<unk>`**；
2. 解码时把 token ID 还原回字节序列，再用 UTF-8 解码（边界或非法字节用 `errors="replace"` 兜底）；只要是合法 UTF-8 输入，`decode(encode(text)) == text` 永远成立。

### 用一个 3 步例子手算 BPE 合并

BPE（Byte Pair Encoding）的训练规则只有一句话：**每一轮统计所有相邻 token 对的出现频次，找出频次最高的一对 `(a, b)`，分配一个新的 token ID，并把序列里所有 `(a, b)` 替换成这个新 ID。**

假设语料字节序列（用字母方便阅读）是 `a b c a b c a b d`，一共 9 个 token，初始词表 `{a:0, b:1, c:2, d:3}`：

1. **第 1 轮**：统计相邻对，`(a, b)` 出现 3 次，`(b, c)` 出现 2 次，`(c, a)` 出现 2 次，`(b, d)` 出现 1 次。最高频是 `(a, b)`，分配新 ID `4 = (0, 1)`。替换后序列变为：`4 c 4 c 4 d`（长度从 9 降到 6）。
2. **第 2 轮**：重新统计相邻对，`(4, c)` 出现 2 次，`(c, 4)` 出现 1 次，`(4, d)` 出现 1 次。最高频是 `(4, c)`，分配新 ID `5 = (4, 2)`。替换后序列变为：`5 5 4 d`（长度降到 4）。
3. **第 3 轮**：如果设定目标词表大小是 6（即只做 2 次合并），训练结束；否则继续合并出现 1 次的相邻对，直到达到目标词表大小 `vocab_size`。

注意一个极容易写错的细节：**编码（encode）新文本时，不能按“哪一对在当前文本里出现最多”来合并，而必须严格按训练时学到的合并优先级（merge rank，越早合并的优先级越高）来执行**。原因很直观：在“测试句子”里某个低频组合可能碰巧出现了两次，但训练出的合并表定义了固定的构词层级，只有按 rank 从小到大依次合并，编码结果才与训练分布完全一致。

![Byte-Level BPE 从 UTF-8 字节流到高频词对迭代合并的过程](/images/v3-bpe-byte-merges.svg)

另外，真实工程里（如 GPT-2 / Tiktoken / DeepSeek 分词器）还会先用一段**预分词正则（pre-tokenization regex）**把文本切分成粗块（单词、数字串、标点、空白符），再在每个块内部单独跑 BPE。这样做的目的很明确：防止 `dog.` 和 `dog,` 和 `dog!` 被分别合并成三个毫无关联的整词，避免浪费宝贵的词表槽位。同时，特殊控制符（如 `<|endoftext|>`、`<|im_start|>`、`<|im_end|>`）会绕过 BPE 合并，直接映射为预留的高位 token ID。

### 完整 `bpe.py` 实现

下面是一份清晰、可直接运行的 Byte-Level BPE 实现，包含训练、编码、解码、特殊 token 处理以及 JSON 保存/加载：

```python
# llm-from-scratch/src/llm_scratch/bpe.py
from __future__ import annotations

import json
import re
from collections import Counter
from pathlib import Path

# 简化版预分词正则：分离单词、连续数字、空白与标点，避免跨类别无意义合并
PRETOKEN_PATTERN = re.compile(
    r"""'s|'t|'re|'ve|'m|'ll|'d| ?[^\s\d\W]+| ?\d+| ?[^\s\w]+|\s+(?!\S)|\s+"""
)


def _count_pairs(chunks: list[list[int]]) -> Counter[tuple[int, int]]:
    counts: Counter[tuple[int, int]] = Counter()
    for ids in chunks:
        for i in range(len(ids) - 1):
            counts[(ids[i], ids[i + 1])] += 1
    return counts


def _merge_pair(ids: list[int], pair: tuple[int, int], new_id: int) -> list[int]:
    merged: list[int] = []
    i = 0
    n = len(ids)
    while i < n:
        if i + 1 < n and ids[i] == pair[0] and ids[i + 1] == pair[1]:
            merged.append(new_id)
            i += 2
        else:
            merged.append(ids[i])
            i += 1
    return merged


class ByteBPETokenizer:
    """支持 UTF-8 无损往返与特殊控制符的 Byte-Level BPE 分词器。"""

    def __init__(self, special_tokens: list[str] | None = None) -> None:
        self.merges: dict[tuple[int, int], int] = {}
        self.vocab: dict[int, bytes] = {i: bytes([i]) for i in range(256)}
        self.special_tokens: dict[str, int] = {}
        self.inverse_special: dict[int, str] = {}
        if special_tokens:
            self._register_special_tokens(special_tokens)

    def _register_special_tokens(self, tokens: list[str]) -> None:
        next_id = max(
            [255, *self.vocab.keys(), *self.special_tokens.values()]
        ) + 1
        for tok in tokens:
            if tok not in self.special_tokens:
                self.special_tokens[tok] = next_id
                self.inverse_special[next_id] = tok
                next_id += 1

    def train(self, text: str, vocab_size: int) -> None:
        if vocab_size < 256:
            raise ValueError(f"vocab_size 必须 >= 256，收到 {vocab_size}")
        num_merges = vocab_size - 256
        self.merges = {}
        self.vocab = {i: bytes([i]) for i in range(256)}

        pieces = PRETOKEN_PATTERN.findall(text)
        chunks = [list(p.encode("utf-8")) for p in pieces]

        for step in range(num_merges):
            counts = _count_pairs(chunks)
            if not counts:
                break
            best_pair, best_freq = max(counts.items(), key=lambda kv: (kv[1], kv[0]))
            if best_freq < 2:
                break
            new_id = 256 + step
            self.merges[best_pair] = new_id
            self.vocab[new_id] = self.vocab[best_pair[0]] + self.vocab[best_pair[1]]
            chunks = [_merge_pair(c, best_pair, new_id) for c in chunks]

        # 特殊 token 统一排在普通词表末尾，避免与 merge ID 冲突
        base = 256 + len(self.merges)
        old_specials = list(self.special_tokens.keys())
        self.special_tokens = {tok: base + idx for idx, tok in enumerate(old_specials)}
        self.inverse_special = {tid: tok for tok, tid in self.special_tokens.items()}

    def _encode_ordinary_piece(self, piece: str) -> list[int]:
        ids = list(piece.encode("utf-8"))
        while len(ids) >= 2:
            counts = _count_pairs([ids])
            # 按训练时的合并顺序（new_id 越小优先级越高）选择下一对
            best_pair = min(counts.keys(), key=lambda p: self.merges.get(p, float("inf")))
            if best_pair not in self.merges:
                break
            ids = _merge_pair(ids, best_pair, self.merges[best_pair])
        return ids

    def encode(self, text: str, allow_special: bool = True) -> list[int]:
        if not allow_special or not self.special_tokens:
            out: list[int] = []
            for piece in PRETOKEN_PATTERN.findall(text):
                out.extend(self._encode_ordinary_piece(piece))
            return out

        special_pattern = "(" + "|".join(re.escape(k) for k in self.special_tokens) + ")"
        parts = re.split(special_pattern, text)
        out = []
        for part in parts:
            if not part:
                continue
            if part in self.special_tokens:
                out.append(self.special_tokens[part])
            else:
                for piece in PRETOKEN_PATTERN.findall(part):
                    out.extend(self._encode_ordinary_piece(piece))
        return out

    def decode(self, ids: list[int]) -> str:
        byte_buf = bytearray()
        out_chunks: list[str] = []
        for tid in ids:
            if tid in self.inverse_special:
                if byte_buf:
                    out_chunks.append(byte_buf.decode("utf-8", errors="replace"))
                    byte_buf.clear()
                out_chunks.append(self.inverse_special[tid])
            elif tid in self.vocab:
                byte_buf.extend(self.vocab[tid])
            else:
                raise KeyError(f"未知 token ID: {tid}")
        if byte_buf:
            out_chunks.append(byte_buf.decode("utf-8", errors="replace"))
        return "".join(out_chunks)

    def save(self, path: str | Path) -> None:
        payload = {
            "merges": [[a, b, new_id] for (a, b), new_id in self.merges.items()],
            "special_tokens": self.special_tokens,
        }
        Path(path).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    @classmethod
    def load(cls, path: str | Path) -> ByteBPETokenizer:
        payload = json.loads(Path(path).read_text(encoding="utf-8"))
        tok = cls()
        tok.merges = {(a, b): new_id for a, b, new_id in payload["merges"]}
        tok.vocab = {i: bytes([i]) for i in range(256)}
        for (a, b), new_id in sorted(tok.merges.items(), key=lambda kv: kv[1]):
            tok.vocab[new_id] = tok.vocab[a] + tok.vocab[b]
        tok.special_tokens = {k: int(v) for k, v in payload["special_tokens"].items()}
        tok.inverse_special = {v: k for k, v in tok.special_tokens.items()}
        return tok
```

留意 `decode` 里对 `byte_buf` 的处理方式：只有连续的普通字节 token 才先拼进同一个 `bytearray` 再整体执行 UTF-8 解码。因为一个汉字在 UTF-8 里占 3 个字节，Emoji 占 4 个字节，在 Byte-Level BPE 中这 3 个字节可能被切分到两个相邻的 token 里；如果逐 token 调用 `.decode("utf-8")`，一定会触发 `UnicodeDecodeError` 或把完整字符拆成乱码替换符。把连续字节先攒到缓冲区再一次性解码，就能保证任意多字节字符都能无损还原。

---

## 语料清洗与 MinHash 近似去重

有了分词器之后，下一步是处理原始语料。网页抓取和文档合集里充满了三类垃圾：低质量模板（Cookie 弹窗、导航栏、纯乱码）、恶意重复（同一个版权声明或 SEO 文章在网页里出现几百次），以及跨文档近似重复（只改了发布日期或标题的新闻通稿）。

重复数据对语言模型的伤害比直觉更大：它会让模型把大量参数容量浪费在“死记硬背”高频段落上，降低泛化能力，而且一旦验证集里混入了训练集副本，验证 loss 会虚低到失去参考价值。

### 精确去重不够，需要近似去重

对文档做 SHA-256 哈希只能捉住**一个字节都不差**的副本。只要两篇文章差了一个空格或一行页脚，SHA-256 就完全不同。衡量两篇文档相似度最经典的指标是 **Jaccard 相似度**：把每篇文档拆成字符或词的 $k$-shingle 集合（比如 5-gram 集合）$A$ 和 $B$，相似度定义为：

$$J(A, B) = \frac{|A \cap B|}{|A \cup B|}$$

先看三个数字：设文档 $A$ 有 4 个特征 `{a, b, c, d}`，文档 $B$ 有 4 个特征 `{a, b, c, e}`。交集 `{a, b, c}` 大小是 3，并集 `{a, b, c, d, e}` 大小是 5，所以 $J(A, B) = 3/5 = 0.6$。

如果语料有 100 万篇文档，两两算交并比需要 $5 \times 10^{11}$ 次集合求交，根本算不动。**MinHash + LSH（局部敏感哈希）** 把这个复杂度拉到了近线性：

1. **MinHash 签名**：随机选 $m$ 个独立哈希函数 $h_1, \dots, h_m$。对每篇文档的 shingle 集合 $S$，记录每个哈希函数作用后的最小值 $\text{sig}_i(S) = \min_{x \in S} h_i(x)$。可以证明一个简洁的结论：两篇文档在同一个哈希函数下最小值相等的概率，**恰好等于它们的 Jaccard 相似度**：

$$\Pr\big[\text{sig}_i(A) = \text{sig}_i(B)\big] = J(A, B)$$

用三个数字直觉验证：如果并集有 5 个元素，其中 3 个在交集里，那么随机排列后“排在最前面的那个元素”正好来自交集的概率就是 $3/5 = 0.6$。用 128 个整型数组成的固定长度签名，就能以极小误差估计任意两篇长文的相似度。

2. **LSH 分带（Banding）**：把 128 维签名切成 $b$ 个带（band），每个带含 $r$ 个哈希值（例如 $b = 16, r = 8$）。只要两篇文档在**至少一个带里**完全撞车，就把它们放进同一个候选桶，只对同桶文档做精确校验。两篇真实相似度为 $s$ 的文档成为候选对的概率呈陡峭的 S 型曲线：

$$P(\text{candidate}) = 1 - \left(1 - s^r\right)^b$$

算一下 $b = 16, r = 8$ 时的三个点：当 $s = 0.2$（不相似）时，碰撞概率几乎为 $0$（约 $4 \times 10^{-5}$）；当 $s = 0.5$ 时，概率约为 $0.06$；当 $s = 0.8$（高度重复）时，碰撞概率跃升至 $1 - (1 - 0.8^8)^{16} \approx 0.95$。绝大多数无关文档根本不会互相见面，而高度相似的副本会被高概率捞进同一个桶。

![从原始语料清洗、MinHash+LSH 去重、Sequence Packing 到 memmap 流式 DataLoader 管线](/images/v3-minhash-memmap-pipeline.svg)

---

## Sequence Packing 与 `numpy.memmap` 流式加载

清洗和去重完成后，每篇文档被分词器编码成一条一维整数序列。此时如果直接采用传统 NLP 里“每条文档单独补 `<pad>` 到固定长度 `max_seq_len`”的做法，GPU 的大半算力都会在算无效的填充位置。

拿三个数字算一笔账：假设 `max_seq_len = 2048`，但语料平均文档长度只有 $512$ 个 token。如果单文档补 `<pad>`，每条序列有 $75\%$ 都是无效 token，有效训练吞吐直接跌到四分之一。

### Sequence Packing（序列拼接）

预训练的标准做法非常简单：**把所有文档依次首尾拼成一条极长的一维 token 流，只在文档之间插入一个文档分隔符（如 `<|endoftext|>`），再按固定步长 `seq_len` 直接切成等长窗口。**

- 填充浪费从 $50\% \sim 75\%$ 直接降到接近 $0\%$；
- 每个训练批次里的 `x` 和 `y` 只需要做一次错位切片：`x = stream[i : i + T]`，`y = stream[i + 1 : i + T + 1]`。

工程上如果更讲究，还会在注意力层配合文档边界掩码（document masking），禁止跨 `<|endoftext|>` 的文档互相偷看对方的历史 KV，避免不同领域文本之间产生虚假的上下文关联。

### 用 `numpy.memmap` 替代全量内存加载

当语料达到几十亿 token 时，即使用 `uint16`（词表 $\le 65{,}535$，每 token 2 字节）存储，100 亿 token 也需要 $20\text{ GB}$。如果使用 `uint32`（现代大词表 $128\text{k}$ 常用），则翻倍到 $40\text{ GB}$。直接用 `np.load` 读进 Python 进程，普通开发机和不少训练节点会直接 OOM。

`numpy.memmap` 利用操作系统的虚拟内存页映射（`mmap`）机制，把磁盘上的扁平二进制文件（如 `train.bin`）当作一个普通 NumPy 数组来索引：

- 只有真正被切片访问到的那一小段数据，才由操作系统按页（通常 4 KB）惰性载入内存；
- 多进程启动时可以共享同一个只读文件页缓存，不必为每个 worker 复制一份全量语料；
- 配合 `pin_memory()` 和非阻塞拷贝（`.to(device, non_blocking=True)`），数据加载几乎完全隐藏在 GPU 计算时间背后。

下面是一个简洁但完全可用于真实预训练的流式批次读取示例：

```python
# llm-from-scratch/src/llm_scratch/data_loader.py (核心示例)
from __future__ import annotations

from pathlib import Path
import numpy as np
import torch


class MemmapTokenDataset:
    """基于 numpy.memmap 的零拷贝定长 token 窗口采样器。"""

    def __init__(
        self,
        bin_path: str | Path,
        seq_len: int,
        dtype: np.dtype = np.uint16,
    ) -> None:
        self.bin_path = Path(bin_path)
        self.seq_len = seq_len
        self.dtype = np.dtype(dtype)
        # mode='r' 只读映射，操作系统自动管理页缓存与回收
        self.tokens = np.memmap(self.bin_path, dtype=self.dtype, mode="r")
        if len(self.tokens) <= seq_len:
            raise ValueError(
                f"语料长度 ({len(self.tokens)}) 必须大于 seq_len ({seq_len})"
            )

    def sample_batch(
        self,
        batch_size: int,
        device: str = "cpu",
        rng: np.random.Generator | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        gen = rng if rng is not None else np.random.default_rng()
        max_start = len(self.tokens) - self.seq_len - 1
        starts = gen.integers(0, max_start, size=(batch_size,))

        xs = np.stack(
            [self.tokens[i : i + self.seq_len].astype(np.int64) for i in starts]
        )
        ys = np.stack(
            [self.tokens[i + 1 : i + 1 + self.seq_len].astype(np.int64) for i in starts]
        )
        x_tensor = torch.from_numpy(xs)
        y_tensor = torch.from_numpy(ys)

        if device.startswith("cuda"):
            x_tensor = x_tensor.pin_memory().to(device, non_blocking=True)
            y_tensor = y_tensor.pin_memory().to(device, non_blocking=True)
        else:
            x_tensor = x_tensor.to(device)
            y_tensor = y_tensor.to(device)
        return x_tensor, y_tensor
```

在多机或严格可复现的预训练里，通常还会把随机采样换成“预洗牌分片 + 顺序游标”，并把当前 `cursor` 写入 checkpoint。这样即使训练到第 3 天机器掉电，也能精确从上一批的下一个 token 继续，不会重复训练同一段语料，也不会跳过未见过的数据。

---

## 动手练习

1. **验证 UTF-8 往返安全**：用 `ByteBPETokenizer` 在一段中英文混合、带 Emoji 与 Python 代码的文本上训练 `vocab_size=320`，然后编码再解码一段包含未见过 Emoji（如火箭或棋子符号）的测试文本，断言 `tok.decode(tok.encode(sample)) == sample`。
2. **对比压缩率**：分别统计上述测试文本在纯 UTF-8 字节级（长度 `len(sample.encode("utf-8"))`）和 `vocab_size=320`、`vocab_size=512` 下的 token 数量，计算各自的平均每 token 字节数（bytes per token）。
3. **验证 LSH 碰撞曲线**：写一段 15 行 Python 脚本，画出 $b = 16, r = 8$ 与 $b = 32, r = 4$ 两条 $P(\text{candidate}) = 1 - (1 - s^r)^b$ 在 $s \in [0, 1]$ 上的值表，观察哪组参数对相似度阈值 $0.8$ 更陡峭、误报率更低。
4. **构建 `train.bin` 并抽样**：把编码后的 token ID 流用 `np.array(ids, dtype=np.uint16).tofile("train.bin")` 落盘，用 `MemmapTokenDataset` 取出 `batch_size=4, seq_len=16` 的 `(x, y)`，验证 `y[:, :-1]` 与 `x[:, 1:]` 逐元素完全相等。
