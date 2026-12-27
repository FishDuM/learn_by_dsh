"""M02 网络协议、流式解码与密码学原语实验实现。

内容覆盖：
1. `raw_tcp_http_get`: 使用裸 TCP socket 手写 HTTP/1.1 GET 请求与响应解析，
   同时支持 `Content-Length` 与 `Transfer-Encoding: chunked` 两种报文定界方式。
2. `incremental_utf8_decode`: 使用 `codecs.getincrementaldecoder("utf-8")`
   正确拼接跨 TCP 分片被截断的多字节 UTF-8 字符（如 3 字节中文或 4 字节 Emoji）。
3. `parse_sse_stream`: 增量 UTF-8 + SSE 协议状态机，支持 `event:`、`id:`、
   多行 `data:`、`:` 注释行以及 `\\n\\n` / `\\r\\n\\r\\n` 事件分隔符。
4. `sha256_hex` / `compute_hmac_sha256_hex` / `verify_hmac_constant_time`:
   内容寻址哈希与常量时间 HMAC 验签，防御时序侧信道攻击。
"""

from __future__ import annotations

import codecs
import hashlib
import hmac
import socket
from dataclasses import dataclass
from typing import Iterable


@dataclass(frozen=True)
class HttpResponse:
    """裸 TCP HTTP/1.1 响应结构。"""

    status_code: int
    headers: dict[str, str]
    body: bytes


@dataclass(frozen=True)
class SseEvent:
    """Server-Sent Events 单条事件。"""

    data: str
    event: str | None = None
    id: str | None = None


def _decode_chunked_body(raw_body: bytes) -> bytes:
    """解析 HTTP/1.1 `Transfer-Encoding: chunked` 编码的响应体。

    分块格式：
      <十六进制长度>[;可选扩展]\\r\\n
      <该长度的原始字节>\\r\\n
      ...
      0\\r\\n
      [可选尾随头]\\r\\n
    """
    out = bytearray()
    pos = 0
    total = len(raw_body)

    while pos < total:
        line_end = raw_body.find(b"\r\n", pos)
        if line_end == -1:
            raise ValueError("chunked 解码失败：缺少分块长度行终止符 CRLF")

        size_line = raw_body[pos:line_end].decode("ascii").strip()
        # 忽略分号后的 chunk extension（RFC 9112 §7.1.1）
        size_token = size_line.split(";", 1)[0].strip()
        try:
            chunk_size = int(size_token, 16)
        except ValueError as exc:
            raise ValueError(f"chunked 解码失败：非法分块长度 {size_token!r}") from exc

        pos = line_end + 2
        if chunk_size == 0:
            break

        if pos + chunk_size > total:
            raise ValueError("chunked 解码失败：报文体提前截断")

        out.extend(raw_body[pos : pos + chunk_size])
        pos += chunk_size

        if raw_body[pos : pos + 2] != b"\r\n":
            raise ValueError("chunked 解码失败：分块数据后缺少 CRLF")
        pos += 2

    return bytes(out)


def raw_tcp_http_get(
    host: str,
    port: int,
    path: str = "/",
    *,
    timeout_sec: float = 5.0,
) -> HttpResponse:
    """使用裸 TCP socket 发送 HTTP/1.1 GET 请求并解析响应。

    不依赖 `urllib` / `http.client` / `requests`，直观呈现 HTTP 报文
    在 TCP 字节流上的真实结构（请求行 + 首部 + 空行 + 响应定界）。
    """
    normalized_path = path if path.startswith("/") else f"/{path}"
    host_header = f"[{host}]:{port}" if ":" in host and not host.startswith("[") else f"{host}:{port}"
    request_bytes = (
        f"GET {normalized_path} HTTP/1.1\r\n"
        f"Host: {host_header}\r\n"
        f"Connection: close\r\n"
        f"Accept: */*\r\n"
        f"\r\n"
    ).encode("ascii")

    chunks: list[bytes] = []
    with socket.create_connection((host, port), timeout=timeout_sec) as sock:
        sock.sendall(request_bytes)
        while True:
            data = sock.recv(4096)
            if not data:
                break
            chunks.append(data)

    raw_response = b"".join(chunks)
    header_sep = raw_response.find(b"\r\n\r\n")
    if header_sep == -1:
        raise ValueError("HTTP 响应格式错误：未找到首部结束空行 CRLFCRLF")

    header_block = raw_response[:header_sep].decode("iso-8859-1")
    raw_body = raw_response[header_sep + 4 :]

    lines = header_block.split("\r\n")
    if not lines:
        raise ValueError("HTTP 响应格式错误：缺少状态行")

    status_parts = lines[0].split(" ", 2)
    if len(status_parts) < 2 or not status_parts[1].isdigit():
        raise ValueError(f"HTTP 状态行格式异常：{lines[0]!r}")
    status_code = int(status_parts[1])

    headers: dict[str, str] = {}
    for line in lines[1:]:
        if ":" not in line:
            continue
        name, value = line.split(":", 1)
        headers[name.strip().lower()] = value.strip()

    transfer_encoding = headers.get("transfer-encoding", "").lower()
    if "chunked" in transfer_encoding:
        body = _decode_chunked_body(raw_body)
    elif "content-length" in headers:
        expected_len = int(headers["content-length"])
        body = raw_body[:expected_len]
    else:
        body = raw_body

    return HttpResponse(status_code=status_code, headers=headers, body=body)


def incremental_utf8_decode(chunks: Iterable[bytes]) -> str:
    """增量解码可能跨分片截断的多字节 UTF-8 字节流。

    如果直接对每个 `bytes` 分片调用 `chunk.decode("utf-8")`，
    当一个 3 字节汉字被拆在两个 TCP 包中时就会抛出 `UnicodeDecodeError`。
    使用 `codecs.getincrementaldecoder("utf-8")()` 会在内部缓存不完整尾字节，
    待下一分片到达后再继续解码。
    """
    decoder = codecs.getincrementaldecoder("utf-8")()
    parts: list[str] = []
    for chunk in chunks:
        if chunk:
            parts.append(decoder.decode(chunk, final=False))
    parts.append(decoder.decode(b"", final=True))
    return "".join(parts)


def parse_sse_stream(chunks: Iterable[bytes]) -> list[SseEvent]:
    """将可能被任意切分的 UTF-8 字节流解析为 SSE 事件列表。

    规则遵循 WHATWG Server-Sent Events 规范核心子集：
    - 先进行增量 UTF-8 解码，并将 `\\r\\n` 统一归一化为 `\\n`。
    - 空行（`\\n\\n` 或 `\\r\\n\\r\\n`）触发一次事件派发。
    - 以 `:` 开头的行是注释/心跳，直接忽略。
    - 支持 `event:`、`id:` 与多行 `data:`（多个 `data:` 行之间用 `\\n` 拼接）。
    - 字段冒号后若紧跟单个前导空格，按规范剥离该空格。
    """
    decoder = codecs.getincrementaldecoder("utf-8")()
    text_buffer = ""
    events: list[SseEvent] = []

    current_event: str | None = None
    current_id: str | None = None
    data_lines: list[str] = []

    def dispatch_event() -> None:
        nonlocal current_event, current_id, data_lines
        if data_lines:
            events.append(
                SseEvent(
                    data="\n".join(data_lines),
                    event=current_event,
                    id=current_id,
                )
            )
        current_event = None
        current_id = None
        data_lines = []

    def process_line(line: str) -> None:
        nonlocal current_event, current_id
        if line == "":
            dispatch_event()
            return
        if line.startswith(":"):
            return

        if ":" in line:
            field, value = line.split(":", 1)
            if value.startswith(" "):
                value = value[1:]
        else:
            field, value = line, ""

        if field == "event":
            current_event = value
        elif field == "id":
            current_id = value
        elif field == "data":
            data_lines.append(value)

    def drain_lines(final: bool = False) -> None:
        nonlocal text_buffer
        while True:
            idx = text_buffer.find("\n")
            if idx == -1:
                break
            raw_line = text_buffer[:idx]
            text_buffer = text_buffer[idx + 1 :]
            # 兼容 CRLF 行尾，防止 `\\r` 残留进字段值
            if raw_line.endswith("\r"):
                raw_line = raw_line[:-1]
            process_line(raw_line)

        if final and text_buffer:
            trailing = text_buffer[:-1] if text_buffer.endswith("\r") else text_buffer
            text_buffer = ""
            process_line(trailing)
            dispatch_event()

    for chunk in chunks:
        if chunk:
            text_buffer += decoder.decode(chunk, final=False)
            drain_lines(final=False)

    text_buffer += decoder.decode(b"", final=True)
    drain_lines(final=True)
    dispatch_event()
    return events


def sha256_hex(data: bytes | str) -> str:
    """计算输入字节或 UTF-8 字符串的 SHA-256 十六进制摘要（小写）。"""
    raw = data.encode("utf-8") if isinstance(data, str) else data
    return hashlib.sha256(raw).hexdigest()


def compute_hmac_sha256_hex(secret: bytes | str, raw_bytes: bytes) -> str:
    """使用密钥和原始请求体字节计算 HMAC-SHA256 十六进制签名。"""
    key = secret.encode("utf-8") if isinstance(secret, str) else secret
    return hmac.new(key, raw_bytes, hashlib.sha256).hexdigest()


def verify_hmac_constant_time(secret: bytes | str, raw_bytes: bytes, signature_hex: str) -> bool:
    """以常量时间比对 HMAC-SHA256 签名，防御时序侧信道攻击。

    兼容 `sha256=<hex>` 前缀与纯 `<hex>` 两种常见 Webhook 头格式，
    并统一转小写后调用 `hmac.compare_digest`。
    """
    expected = compute_hmac_sha256_hex(secret, raw_bytes)
    provided = signature_hex.strip().lower()
    if provided.startswith("sha256="):
        provided = provided[len("sha256=") :]
    return hmac.compare_digest(expected, provided)
