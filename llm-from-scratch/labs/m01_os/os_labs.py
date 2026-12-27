"""M01 操作系统原语实验实现。

覆盖四个核心工程防线：
1. `resolve_safe_path`: 通过 `realpath` + `commonpath` 防御 `../` 目录穿越、
   符号链接逃逸与兄弟前缀碰撞（如 `/tmp/app` vs `/tmp/app-evil`）。
2. `run_in_process_group`: 使用独立会话（进程组）隔离执行子命令，
   清洗敏感环境变量，并用双线程并发排空 stdout/stderr 避免 64KB 管道死锁；
   超时后按 `SIGTERM -> 宽限期 -> SIGKILL` 回收整个进程树。
3. `write_file_atomic`: 同目录临时文件 + `flush` + `fsync` + 原子 `os.replace`
   + 目录 `fsync`（对不支持目录 fsync 的文件系统做安全降级）。
4. `recover_jsonl_torn_tail`: 逐行校验追加式 JSONL 日志，截断崩溃残留的半截尾行。
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence


@dataclass(frozen=True)
class ProcessGroupResult:
    """进程组执行结果。"""

    returncode: int | None
    stdout: bytes
    stderr: bytes
    timed_out: bool


def resolve_safe_path(workspace_root: str | os.PathLike[str], user_path: str | os.PathLike[str]) -> str:
    """将用户输入路径安全解析为工作区内的规范绝对路径。

    关键边界与防御原理：
    - 若 `user_path` 含空字节 `\\x00`，直接拒绝（防止 C 层字符串截断）。
    - 先用 `os.path.realpath` 规范化 `workspace_root`（在 macOS 上会自动将
      `/var` 解析为 `/private/var`，避免误报越界）。
    - 若 `user_path` 为相对路径则拼接至 `real_root`，再调用 `os.path.realpath`
      展开所有 `.`、`..` 与符号链接。对于尚不存在的目标文件，Python 的
      `os.path.realpath` 会沿路径解析到最深已存在的祖先目录再拼接后缀，
      从而同样防御“通过父目录符号链接逃逸新建文件”。
    - 使用 `os.path.commonpath([real_root, real_target]) == real_root` 判断边界，
      而非危险的 `startswith` 字符串前缀匹配（后者会把 `/tmp/app-evil` 误判为在 `/tmp/app` 内）。
    """
    raw_user = os.fspath(user_path)
    if "\x00" in raw_user:
        raise ValueError("路径包含非法空字节 (NUL byte)")

    real_root = os.path.realpath(os.fspath(workspace_root))
    candidate = raw_user if os.path.isabs(raw_user) else os.path.join(real_root, raw_user)
    real_target = os.path.realpath(candidate)

    try:
        common = os.path.commonpath([real_root, real_target])
    except ValueError as exc:
        # Windows 跨盘符等场景下 commonpath 会抛出 ValueError
        raise ValueError(f"路径越界：无法与工作区建立公共根路径: {raw_user}") from exc

    if common != real_root:
        raise ValueError(f"路径越界：拒绝访问工作区之外的目标 {raw_user!r} -> {real_target!r}")

    return real_target


def _build_sanitized_env(
    extra_env: Mapping[str, str] | None,
    strip_env_prefixes: Sequence[str],
) -> dict[str, str]:
    """复制父进程环境并剔除敏感前缀变量，随后叠加显式传入的 `extra_env`。"""
    env = dict(os.environ)
    if strip_env_prefixes:
        for key in list(env.keys()):
            if any(key.startswith(prefix) for prefix in strip_env_prefixes):
                env.pop(key, None)
    if extra_env:
        env.update(extra_env)
    return env


def _drain_stream(stream: Any, chunks: list[bytes]) -> None:
    """持续读取管道直至 EOF，防止子进程输出超过 64KB 时管道写满死锁。"""
    try:
        while True:
            data = stream.read(8192)
            if not data:
                break
            chunks.append(data)
    finally:
        try:
            stream.close()
        except OSError:
            pass


def _kill_process_group(pid: int, sig: int) -> None:
    """向指定进程组发送信号，若进程组已退出则静默忽略。"""
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass
    except PermissionError:
        pass


def run_in_process_group(
    cmd: Sequence[str],
    *,
    timeout_sec: float = 5.0,
    extra_env: Mapping[str, str] | None = None,
    strip_env_prefixes: Sequence[str] = (),
    cwd: str | os.PathLike[str] | None = None,
    grace_period_sec: float = 0.5,
) -> ProcessGroupResult:
    """在独立进程组中执行命令，并发排空管道并在超时时回收整个进程树。

    关键机制：
    - `start_new_session=True` 会让子进程调用 `setsid()`，成为新进程组组长（pgid == pid）。
      这样子进程再派生的孙子进程默认继承同一进程组，便于一次性回收。
    - 严禁在存在大输出风险时先 `proc.wait()` 再 `read()`：当 stdout 或 stderr
      任一管道缓冲写满（POSIX 通常 64KB），子进程阻塞在 `write()`、父进程阻塞在 `wait()`，
      形成经典双向死锁。因此必须用独立线程并发消费两个管道。
    - 超时升级策略：先发 `SIGTERM` 给进程组，等待 `grace_period_sec`；若仍未退出，
      立即发 `SIGKILL` 强制结束整个进程组。
    """
    if not cmd:
        raise ValueError("cmd 不能为空")

    env = _build_sanitized_env(extra_env, strip_env_prefixes)
    proc = subprocess.Popen(
        list(cmd),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=os.fspath(cwd) if cwd is not None else None,
        env=env,
        start_new_session=True,
    )

    stdout_chunks: list[bytes] = []
    stderr_chunks: list[bytes] = []

    t_out = threading.Thread(target=_drain_stream, args=(proc.stdout, stdout_chunks), daemon=True)
    t_err = threading.Thread(target=_drain_stream, args=(proc.stderr, stderr_chunks), daemon=True)
    t_out.start()
    t_err.start()

    timed_out = False
    try:
        proc.wait(timeout=timeout_sec)
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_process_group(proc.pid, signal.SIGTERM)
        deadline = time.monotonic() + grace_period_sec
        while proc.poll() is None and time.monotonic() < deadline:
            time.sleep(0.02)
        if proc.poll() is None:
            _kill_process_group(proc.pid, signal.SIGKILL)
        else:
            # 即使组长已退出，也可能有孤儿孙子进程仍留在同一进程组内，
            # 这里补发一次 SIGKILL 确保整组彻底清理。
            _kill_process_group(proc.pid, signal.SIGKILL)
        proc.wait()

    # 等待排空线程读完缓冲区；超时后若有遗留进程异常持有着管道 FD，设合理超时避免卡死
    join_timeout = 1.0 if timed_out else None
    t_out.join(timeout=join_timeout)
    t_err.join(timeout=join_timeout)

    return ProcessGroupResult(
        returncode=proc.returncode,
        stdout=b"".join(stdout_chunks),
        stderr=b"".join(stderr_chunks),
        timed_out=timed_out,
    )


def _fsync_directory(dir_path: str) -> None:
    """对目录描述符执行 fsync，保证 rename 目录项持久化。

    某些平台或虚拟文件系统（如部分容器挂载/Windows）不支持对目录执行 fsync，
    捕获 OSError 后安全降级，不影响已经完成的原子替换。
    """
    dir_fd: int | None = None
    try:
        flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
        dir_fd = os.open(dir_path, flags)
        os.fsync(dir_fd)
    except OSError:
        pass
    finally:
        if dir_fd is not None:
            try:
                os.close(dir_fd)
            except OSError:
                pass


def write_file_atomic(target_path: str | os.PathLike[str], content: str | bytes) -> str:
    """原子写入文件：同目录临时文件 -> fsync -> os.replace -> 目录 fsync。

    为什么必须将临时文件创建在目标文件的“同一目录”？
    因为 `os.replace`（POSIX `rename(2)`）仅在同一文件系统挂载点内保证原子性；
    若跨分区（例如把临时文件放在 `/tmp` 而目标在项目盘），会退化为拷贝或报 EXDEV 错误。
    """
    target = os.fspath(target_path)
    parent_dir = os.path.dirname(os.path.abspath(target))
    os.makedirs(parent_dir, exist_ok=True)

    payload = content.encode("utf-8") if isinstance(content, str) else content
    tmp_path: str | None = None
    try:
        fd, tmp_path = tempfile.mkstemp(prefix=".tmp-", suffix=".atomic", dir=parent_dir)
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target)
        tmp_path = None  # 已成功替换，后续不再删除
        _fsync_directory(parent_dir)
        return target
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def recover_jsonl_torn_tail(jsonl_path: str | os.PathLike[str]) -> tuple[list[Any], int]:
    """扫描并恢复追加式 JSONL 文件，自动截断崩溃残留的半截尾部记录。

    设计说明：
    - 以二进制模式读取并按字节记录每条合法行的结束偏移 `valid_end_offset`。
    - 对非空行做 UTF-8 解码与 `json.loads` 校验。
    - 若某行出现在文件尾部且解码/解析失败，则认定为崩溃写入导致的“撕裂尾行（torn tail）”，
      将文件原地截断至最后一个合法偏移，返回 `(合法记录列表, 被截断字节数)`。
    - 若中间行损坏但后续仍有合法行，同样会在严格顺序日志语义下停在首个损坏点并截断，
      保证调用方得到的前缀快照严格自洽。
    """
    path = Path(jsonl_path)
    if not path.exists():
        return [], 0

    raw = path.read_bytes()
    if not raw:
        return [], 0

    valid_records: list[Any] = []
    valid_end_offset = 0
    cursor = 0
    total_len = len(raw)

    while cursor < total_len:
        nl_index = raw.find(b"\n", cursor)
        if nl_index == -1:
            line_bytes = raw[cursor:]
            line_end = total_len
        else:
            line_bytes = raw[cursor:nl_index]
            line_end = nl_index + 1

        stripped = line_bytes.strip()
        if not stripped:
            # 忽略空行但推进合法偏移
            cursor = line_end
            valid_end_offset = line_end
            continue

        try:
            decoded = stripped.decode("utf-8")
            record = json.loads(decoded)
        except (UnicodeDecodeError, json.JSONDecodeError):
            # 发现损坏记录：停在此处，将其后全部视为不可信撕裂尾部
            break

        valid_records.append(record)
        valid_end_offset = line_end
        cursor = line_end

    dropped_tail_bytes = total_len - valid_end_offset
    if dropped_tail_bytes > 0:
        with open(path, "r+b") as handle:
            handle.truncate(valid_end_offset)
            handle.flush()
            os.fsync(handle.fileno())

    return valid_records, dropped_tail_bytes
