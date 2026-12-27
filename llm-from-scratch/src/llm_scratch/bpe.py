"""字节级 BPE 分词器、MinHash 近重复去重与 Memmap 打包数据集。

本模块覆盖现代大模型预训练的数据工程管线：
1. ``ByteLevelBPE``：以 256 个原始 UTF-8 字节为初始词表，迭代合并最高频相邻 token 对，
   从结构上保证任意 Unicode 文本（中文、表情符号、代码、特殊符号）100% 无损往返。
2. ``minhash_jaccard_dedup``：基于字符 n-gram shingle 的 MinHash 签名估计 Jaccard 相似度，
   高效剔除预训练语料中的近似重复文档。
3. ``save_packed_memmap`` 与 ``PackedMemmapDataset``：使用 ``numpy.memmap`` 将 token 序列
   连续落盘，支持零全量内存加载的随机切片读取。
"""

from __future__ import annotations

import hashlib
import os
from collections import Counter
from pathlib import Path
from typing import Sequence

import numpy as np
import torch
from torch.utils.data import Dataset


# 2^31 - 1（梅森素数），用于通用线性哈希 (a * h + b) % PRIME
_MERSENNE_PRIME = (1 << 31) - 1


class ByteLevelBPE:
    """无损字节级 BPE（Byte-Pair Encoding）分词器。

    - ID ``0..255`` 固定对应单个原始 UTF-8 字节 ``bytes([i])``。
    - ID ``256..vocab_size-1`` 对应训练阶段学到的合并规则。
    """

    def __init__(self) -> None:
        self.merges: dict[tuple[int, int], int] = {}
        self.vocab: dict[int, bytes] = {i: bytes([i]) for i in range(256)}
        self.vocab_size: int = 256

    @staticmethod
    def _get_pair_stats(ids: Sequence[int]) -> Counter[tuple[int, int]]:
        stats: Counter[tuple[int, int]] = Counter()
        for a, b in zip(ids, ids[1:]):
            stats[(a, b)] += 1
        return stats

    @staticmethod
    def _merge_pair(ids: list[int], pair: tuple[int, int], new_id: int) -> list[int]:
        merged: list[int] = []
        i = 0
        n = len(ids)
        while i < n:
            if i < n - 1 and ids[i] == pair[0] and ids[i + 1] == pair[1]:
                merged.append(new_id)
                i += 2
            else:
                merged.append(ids[i])
                i += 1
        return merged

    def train(self, text: str, vocab_size: int = 320) -> "ByteLevelBPE":
        """在给定语料上训练 BPE 合并表。

        Args:
            text: 训练语料字符串。
            vocab_size: 目标词表大小（必须 ``>= 256``）。
        """
        if vocab_size < 256:
            raise ValueError(f"ByteLevelBPE 的 vocab_size 必须 >= 256，当前为 {vocab_size}")

        self.merges = {}
        self.vocab = {i: bytes([i]) for i in range(256)}
        self.vocab_size = 256

        num_merges = vocab_size - 256
        ids = list(text.encode("utf-8"))

        for step in range(num_merges):
            if len(ids) < 2:
                break
            stats = self._get_pair_stats(ids)
            if not stats:
                break
            # 按频次降序，平局时按 token pair 字典序保证确定性
            best_pair = min(stats.items(), key=lambda kv: (-kv[1], kv[0]))[0]
            if stats[best_pair] < 2:
                # 若所有二元组最多只出现 1 次，继续合并无压缩收益
                break
            new_id = 256 + step
            self.merges[best_pair] = new_id
            self.vocab[new_id] = self.vocab[best_pair[0]] + self.vocab[best_pair[1]]
            ids = self._merge_pair(ids, best_pair, new_id)

        self.vocab_size = 256 + len(self.merges)
        return self

    def encode(self, text: str) -> list[int]:
        """将任意 UTF-8 文本编码为 token ID 列表。"""
        if not text:
            return []
        ids = list(text.encode("utf-8"))
        while len(ids) >= 2:
            stats = self._get_pair_stats(ids)
            # 按训练时的先后顺序（new_id 越小越先合并）选择最先学到的可用规则
            best_pair = min(stats.keys(), key=lambda p: self.merges.get(p, float("inf")))
            if best_pair not in self.merges:
                break
            ids = self._merge_pair(ids, best_pair, self.merges[best_pair])
        return ids

    def decode(self, ids: Sequence[int]) -> str:
        """将 token ID 序列无损解码为 UTF-8 字符串。"""
        if not ids:
            return ""
        raw = b"".join(self.vocab[i] for i in ids)
        return raw.decode("utf-8", errors="replace")


def _shingle_hashes(text: str, k: int = 3) -> set[int]:
    """将文本切片为规范化后的字符 k-gram shingle，并映射为 31 位整数哈希集合。"""
    normalized = " ".join(text.lower().split())
    if not normalized:
        return set()
    if len(normalized) <= k:
        shingles = {normalized}
    else:
        shingles = {normalized[i : i + k] for i in range(len(normalized) - k + 1)}
    hashes: set[int] = set()
    for s in shingles:
        digest = hashlib.blake2b(s.encode("utf-8"), digest_size=8).digest()
        hashes.add(int.from_bytes(digest, "little") % _MERSENNE_PRIME)
    return hashes


def _minhash_signature(shingles: set[int], coeffs: np.ndarray) -> np.ndarray:
    """为单个文档的 shingle 哈希集合计算长度为 ``num_perm`` 的 MinHash 签名。

    数学直觉：对均匀随机排列 :math:`\\pi`，有
    :math:`\\Pr[\\min \\pi(A) = \\min \\pi(B)] = \\frac{|A \\cap B|}{|A \\cup B|} = J(A, B)`。
    """
    num_perm = coeffs.shape[0]
    if not shingles:
        return np.full(num_perm, _MERSENNE_PRIME, dtype=np.int64)
    vals = np.fromiter(shingles, dtype=np.int64)  # (M,)
    a = coeffs[:, 0:1]  # (num_perm, 1)
    b = coeffs[:, 1:2]  # (num_perm, 1)
    # 广播计算所有排列下的哈希值并取最小值 -> (num_perm,)
    hashed = (a * vals[None, :] + b) % _MERSENNE_PRIME
    return hashed.min(axis=1)


def minhash_jaccard_dedup(
    docs: Sequence[str],
    num_perm: int = 32,
    threshold: float = 0.8,
    shingle_size: int = 3,
    seed: int = 42,
) -> list[str]:
    """基于 MinHash 签名的近似 Jaccard 去重，保留首次出现的文档。

    Args:
        docs: 输入文档列表。
        num_perm: MinHash 排列（哈希函数）数量，越大方差越小。
        threshold: 估计 Jaccard 相似度阈值；``>= threshold`` 视为近重复并剔除。
        shingle_size: 字符 n-gram 长度，兼顾英文单词碎片与中文连续字符。
        seed: 随机种子，保证实验可复现。
    """
    if not docs:
        return []
    rng = np.random.default_rng(seed)
    a = rng.integers(1, _MERSENNE_PRIME - 1, size=(num_perm, 1), dtype=np.int64)
    b = rng.integers(0, _MERSENNE_PRIME - 1, size=(num_perm, 1), dtype=np.int64)
    coeffs = np.concatenate([a, b], axis=1)  # (num_perm, 2)

    kept_docs: list[str] = []
    kept_sigs: list[np.ndarray] = []

    for doc in docs:
        sig = _minhash_signature(_shingle_hashes(doc, k=shingle_size), coeffs)
        is_dup = False
        for prev_sig in kept_sigs:
            est_jaccard = float(np.mean(sig == prev_sig))
            if est_jaccard >= threshold:
                is_dup = True
                break
        if not is_dup:
            kept_docs.append(doc)
            kept_sigs.append(sig)
    return kept_docs


def save_packed_memmap(
    token_ids: Sequence[int] | np.ndarray,
    path: str | os.PathLike[str],
    dtype: np.dtype | type = np.uint32,
) -> Path:
    """将扁平化的 token ID 序列打包写入 ``numpy.memmap`` 二进制文件。"""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    arr = np.asarray(token_ids, dtype=dtype)
    if arr.ndim != 1:
        raise ValueError(f"token_ids 必须是一维序列，当前形状为 {arr.shape}")
    mm = np.memmap(str(target), dtype=dtype, mode="w+", shape=(arr.shape[0],))
    mm[:] = arr
    mm.flush()
    del mm
    return target


class PackedMemmapDataset(Dataset[tuple[torch.Tensor, torch.Tensor]]):
    """基于 ``numpy.memmap`` 的只读打包语言模型数据集。

    每条样本返回 ``(x, y)``：
    - ``x``: 形状 ``(seq_len,)``，dtype ``torch.long``，输入 token 窗口。
    - ``y``: 形状 ``(seq_len,)``，dtype ``torch.long``，右移 1 位的下一个 token 目标。
    """

    def __init__(
        self,
        path: str | os.PathLike[str],
        seq_len: int,
        dtype: np.dtype | type = np.uint32,
    ) -> None:
        if seq_len <= 0:
            raise ValueError(f"seq_len 必须为正整数，当前为 {seq_len}")
        self.path = Path(path)
        self.seq_len = seq_len
        self.dtype = np.dtype(dtype)
        self._data = np.memmap(str(self.path), dtype=self.dtype, mode="r")
        # 至少需要 seq_len + 1 个 token 才能构成一组 (x, y)
        self._num_samples = max(0, (len(self._data) - 1) // self.seq_len)

    def __len__(self) -> int:
        return self._num_samples

    def __getitem__(self, idx: int) -> tuple[torch.Tensor, torch.Tensor]:
        if idx < 0 or idx >= self._num_samples:
            raise IndexError(f"索引 {idx} 超出范围 [0, {self._num_samples})")
        start = idx * self.seq_len
        end = start + self.seq_len + 1
        chunk = np.array(self._data[start:end], dtype=np.int64, copy=True)
        x = torch.from_numpy(chunk[:-1])
        y = torch.from_numpy(chunk[1:])
        return x, y


__all__ = [
    "ByteLevelBPE",
    "minhash_jaccard_dedup",
    "save_packed_memmap",
    "PackedMemmapDataset",
]
