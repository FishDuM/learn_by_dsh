"""M01-M02 与环境基准的综合 pytest 验证套件。"""

from __future__ import annotations

import hashlib
import json
import os
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from labs.m01_os import (
    recover_jsonl_torn_tail,
    resolve_safe_path,
    run_in_process_group,
    write_file_atomic,
)
from labs.m02_net import (
    compute_hmac_sha256_hex,
    incremental_utf8_decode,
    parse_sse_stream,
    raw_tcp_http_get,
    sha256_hex,
    verify_hmac_constant_time,
)
from llm_scratch.env_check import benchmark_matmul, select_best_device


def test_device_matmul_benchmark() -> None:
    """在当前机器最优设备（MPS/CUDA/CPU）上执行真实 float32 矩阵乘基准。"""
    device = select_best_device()
    result = benchmark_matmul(device=device, size=256)
    assert result["device"] == str(device)
    assert result["elapsed_ms"] >= 0.0
    assert result["gflops"] > 0.0


def test_resolve_safe_path_defeats_traversal_symlink_and_prefix_collision(tmp_path: Path) -> None:
    """覆盖正常路径、目录穿越、符号链接逃逸与兄弟前缀碰撞。"""
    workspace = tmp_path / "app"
    sibling_evil = tmp_path / "app-evil"
    outside = tmp_path / "outside"
    workspace.mkdir()
    sibling_evil.mkdir()
    outside.mkdir()

    safe_file = workspace / "notes" / "hello.txt"
    safe_file.parent.mkdir(parents=True)
    safe_file.write_text("ok", encoding="utf-8")

    # 1) 正常相对路径与尚不存在的新文件路径
    assert resolve_safe_path(workspace, "notes/hello.txt") == os.path.realpath(safe_file)
    assert resolve_safe_path(workspace, "notes/new_file.txt") == os.path.realpath(
        workspace / "notes" / "new_file.txt"
    )

    # 2) ../ 目录穿越
    with pytest.raises(ValueError):
        resolve_safe_path(workspace, "../outside/secret.txt")

    # 3) 兄弟前缀碰撞（/tmp/app vs /tmp/app-evil）
    evil_file = sibling_evil / "secret.txt"
    evil_file.write_text("evil", encoding="utf-8")
    with pytest.raises(ValueError):
        resolve_safe_path(workspace, str(evil_file))

    # 4) 符号链接逃逸
    link_path = workspace / "escape_link"
    link_path.symlink_to(outside)
    with pytest.raises(ValueError):
        resolve_safe_path(workspace, "escape_link/secret.txt")


def test_process_group_timeout_kills_grandchild(tmp_path: Path) -> None:
    """超时必须连带终止子进程派生出的孙子进程。"""
    pid_file = tmp_path / "grandchild.pid"
    script = (
        "import subprocess, sys, time\n"
        "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
        f"open({str(pid_file)!r}, 'w').write(str(p.pid))\n"
        "time.sleep(30)\n"
    )

    result = run_in_process_group(
        [sys.executable, "-c", script],
        timeout_sec=0.5,
        extra_env={"TEST_FLAG": "1"},
        strip_env_prefixes=("SECRET_",),
    )
    assert result.timed_out is True
    assert pid_file.exists()

    grandchild_pid = int(pid_file.read_text(encoding="utf-8").strip())
    # 等待内核完成进程回收
    deadline = time.monotonic() + 2.0
    alive = True
    while time.monotonic() < deadline:
        try:
            os.kill(grandchild_pid, 0)
            time.sleep(0.05)
        except ProcessLookupError:
            alive = False
            break
    assert alive is False, f"孙子进程 {grandchild_pid} 仍在存活，进程组清理失败"


def test_process_group_large_stdout_no_deadlock() -> None:
    """超过 128KB 的 stdout 输出不能触发 64KB 管道死锁。"""
    script = "import sys; sys.stdout.write('A' * 196608); sys.stderr.write('B' * 8192)"
    result = run_in_process_group([sys.executable, "-c", script], timeout_sec=5.0)
    assert result.timed_out is False
    assert result.returncode == 0
    assert len(result.stdout) == 196608
    assert len(result.stderr) == 8192


def test_atomic_write_and_jsonl_torn_tail_recovery(tmp_path: Path) -> None:
    """原子写入不留残留临时文件；JSONL 崩溃撕裂尾行可被精确截断。"""
    target = tmp_path / "state.json"
    write_file_atomic(target, '{"step": 1, "msg": "你好"}')
    assert json.loads(target.read_text(encoding="utf-8")) == {"step": 1, "msg": "你好"}
    leftovers = [p for p in tmp_path.iterdir() if p.name.startswith(".tmp-")]
    assert leftovers == []

    log_path = tmp_path / "events.jsonl"
    good_lines = (
        json.dumps({"id": 1, "text": "alpha"}) + "\n"
        + json.dumps({"id": 2, "text": "中文记录"}) + "\n"
    ).encode("utf-8")
    torn_tail = b'{"id": 3, "text": "unfin'
    log_path.write_bytes(good_lines + torn_tail)

    records, dropped = recover_jsonl_torn_tail(log_path)
    assert records == [{"id": 1, "text": "alpha"}, {"id": 2, "text": "中文记录"}]
    assert dropped == len(torn_tail)
    assert log_path.read_bytes() == good_lines


def test_raw_tcp_http_content_length_and_chunked() -> None:
    """通过真实本地 HTTP server（端口 0）同时验证 Content-Length 与 chunked 响应。"""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            if self.path == "/fixed":
                body = "固定长度响应".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path == "/chunked":
                part1 = "第一块-".encode("utf-8")
                part2 = "第二块中文".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                for part in (part1, part2):
                    self.wfile.write(f"{len(part):x}\r\n".encode("ascii"))
                    self.wfile.write(part + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
            else:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        fixed_resp = raw_tcp_http_get("127.0.0.1", port, "/fixed")
        assert fixed_resp.status_code == 200
        assert fixed_resp.body.decode("utf-8") == "固定长度响应"

        chunked_resp = raw_tcp_http_get("127.0.0.1", port, "/chunked")
        assert chunked_resp.status_code == 200
        assert chunked_resp.body.decode("utf-8") == "第一块-第二块中文"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)


def test_split_multibyte_utf8_and_sse_stream() -> None:
    """将 3 字节中文字符拆成单字节分片后，增量 UTF-8 与 SSE 状态机仍应精确还原。"""
    text = "你好大模型"
    raw = text.encode("utf-8")
    # 故意按 1 字节切分，破坏所有多字节字符边界
    one_byte_chunks = [raw[i : i + 1] for i in range(len(raw))]
    assert incremental_utf8_decode(one_byte_chunks) == text

    sse_payload = (
        ": heartbeat\r\n\r\n"
        "id: 42\r\n"
        "event: delta\r\n"
        "data: 第一行\r\n"
        "data: 第二行你好\r\n\r\n"
        "data: 收尾消息\n\n"
    ).encode("utf-8")
    # 按 2 字节切分，跨多字节字符和 CRLF 边界
    sse_chunks = [sse_payload[i : i + 2] for i in range(0, len(sse_payload), 2)]
    events = parse_sse_stream(sse_chunks)

    assert len(events) == 2
    assert events[0].id == "42"
    assert events[0].event == "delta"
    assert events[0].data == "第一行\n第二行你好"
    assert events[1].event is None
    assert events[1].data == "收尾消息"


def test_sha256_and_hmac_constant_time() -> None:
    """验证 SHA-256 摘要以及 HMAC 常量时间验签（通过/篡改拒绝/长度不等安全）。"""
    payload = b'{"event":"push","msg":"hello"}'
    assert sha256_hex(payload) == hashlib.sha256(payload).hexdigest()

    secret = "webhook-secret-key"
    sig = compute_hmac_sha256_hex(secret, payload)
    assert verify_hmac_constant_time(secret, payload, sig) is True
    assert verify_hmac_constant_time(secret, payload, f"sha256={sig}") is True
    assert verify_hmac_constant_time(secret, payload + b"!", sig) is False
    assert verify_hmac_constant_time(secret, payload, "short") is False
