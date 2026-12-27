# 2.1 TCP 裸套接字与手写 HTTP/1.1 解析

::: tip 零基础导读：这一篇只讲 1 个核心问题
**这一篇只解决一件事：网络传过来的是一条没有“换行”的连续字节流，程序怎么知道一条 HTTP 消息从哪开始、到哪结束。** 你不用先背下整个网络协议栈，只要跟着亲手拆开 `\r\n\r\n`、`Content-Length` 和 `chunked` 分块，就能彻底看懂 `fetch` 背后在干什么。文末的 `进阶深潜` 折叠块（面试连环问与推理网关细节）是选读内容，初学时可以先跳过。
:::

![HTTP 与流式字节解析全景示意图](/images/zero-http-and-stream-anatomy.svg)

当你调用 `fetch("http://127.0.0.1:8080/v1/chat/completions")` 或 Python 的 `requests.get(...)` 时，你的代码看起来像是在“调用一个远程函数”：发出去一个请求对象，等一会儿收到一个响应对象。然而，操作系统内核和网卡根本不懂什么是 JSON、什么是 Header，甚至不懂什么是 HTTP。它们唯一认识的东西，是**跨越进程与机器边界的连续字节流（Byte Stream）**。

如果把网络协议栈比作寄快递，高级 HTTP 客户端库就像全自动代办管家，帮你打包、贴单、催件、拆箱。但当你以后写大模型推理网关、排查 Agent 工具调用超时、调试 SSE 流式断连或诊断 `EADDRINUSE` 端口冲突时，管家一旦报错，不懂底层字节流的人只能对着堆栈信息发呆。本节我们彻底扔掉 `fetch`、`http`、`urllib` 和 `requests`，从裸 TCP `socket` 开始，亲手敲出能正确处理粘包、拆包、`Content-Length` 与 `Transfer-Encoding: chunked` 的 HTTP/1.1 解析器。

---

## 一、生活直觉与第一性原理

### 1.1 IP 地址、`127.0.0.1` vs `0.0.0.0` 与端口

如果把每一台连入网络的电脑看作一栋写字楼，那么 **IP 地址** 就是这栋楼的门牌号，而 **端口（Port，范围 0～65535，本质是一个 16 位无符号整数）** 就是楼里的房间号。操作系统内核收到一个数据包时，先看目标 IP 决定是不是送到本机，再看目标端口号决定交给哪一个正在监听的进程。

初学者最容易混淆的两个 IP 地址是 `127.0.0.1` 和 `0.0.0.0`：

- **`127.0.0.1`（回环地址，Loopback）**：相当于写字楼的“内部信箱”。数据包根本不会经过物理网卡发到路由器，而是在操作系统内核内存里直接绕一圈返回本机。只要你的服务绑定在 `127.0.0.1:8000`，同一台机器上的浏览器或脚本可以连上，但局域网里的另一台手机或 Docker 宿主机绝无可能访问到它。它天生是一道安全隔离墙——本机开发服务、Agent 本地控制面板优先绑定 `127.0.0.1`。
- **`0.0.0.0`（通配地址，INADDR_ANY）**：相当于告诉前台“无论是从内部信箱、公司 Wi-Fi 网卡、有线网卡还是 VPN 虚拟网卡寄给 8000 号房间的信，全部转交给我”。当你的模型推理服务部署在容器或云主机上需要被外部访问时，必须监听 `0.0.0.0`。但你绝不能在客户端发起连接时写 `connect("0.0.0.0", 8000)` 作为通用跨平台地址（某些系统会将其当作本机，Windows 上会直接报错）。

再来说说端口的三个经典现象：

1. **知名端口（0～1023）**：如 HTTP 的 `80`、HTTPS 的 `443`、SSH 的 `22`。在类 Unix 系统上，绑定 1024 以下端口通常需要超级用户权限。
2. **临时端口（Ephemeral Port，绑定端口 `0`）**：在自动化测试或并行启动多个本地服务时，硬编码 `3000` 或 `8080` 很容易撞车。把端口传为 `0`，就是在向内核申请：“请帮我从系统空闲端口池里挑一个没被占用的房间，并告诉我号码。”我们仓库里的 `llm-from-scratch/tests/test_env_and_vol1.py` 正是使用 `("127.0.0.1", 0)` 来杜绝并行测试端口冲突。
3. **`EADDRINUSE`（Address already in use）**：当一个进程正在监听某个端口，或者它刚被强杀但内核还保留着 `TIME_WAIT` 状态时，另一个进程再试图绑定同一对 `(IP, Port)`，内核就会抛出 `EADDRINUSE`。

### 1.2 三次握手与四次挥手：为什么不是两次或三次？

TCP 是面向连接的可靠字节流协议。建立连接前，客户端和服务端必须确认“双方都能发、双方都能收、且各自知道对方的起始序号”。这就像两个人打电话测试对讲机：

- **第一次握手（SYN）**：客户端说：“喂，我听得到，我的初始序号是 `seq = x`，你能听到吗？”
- **第二次握手（SYN + ACK）**：服务端说：“我听到你了，期待你的下一个字节是 `ack = x + 1`；我自己的初始序号是 `seq = y`，你能听到我吗？”
- **第三次握手（ACK）**：客户端说：“我听到你了，期待你的下一个字节是 `ack = y + 1`。通话开始！”

为什么不能省掉第三次？因为如果网络里滞留了一个几秒前的“幽灵 SYN”突然到达服务端，服务端回一次 `SYN + ACK` 就直接分配内存进入已连接状态，而客户端根本没发起这次连接，直接忽略该包，服务端就会白白占着资源等下去（资源泄漏）。第三次握手让服务端确信：**客户端确实在此时此刻活着并愿意建立连接**。

断开连接时则需要**四次挥手**，核心原因是 TCP 连接是**全双工**的（像两根独立的单向水管，客户端到服务端一根，服务端到客户端一根）：

- 客户端发 `FIN`：“我这边没数据要发了，准备关我这根水管（但你还能继续给我发）。”
- 服务端回 `ACK`：“收到，我知道你不发了。”此时连接进入**半关闭（Half-Close）**状态——服务端可能还要把剩余的几个 Token 刷完。
- 服务端数据发完后发 `FIN`：“我这边也没数据要发了，关我这根水管。”
- 客户端回 `ACK`：“收到！”并进入 **`TIME_WAIT`** 状态等待 `2 * MSL`（通常 30～120 秒），确保最后一个 ACK 没丢，且旧连接的迷途数据包不会混入刚在同端口新建的连接。

### 1.3 第一性原理：字节流没有消息边界！

![TCP 三次握手、四次挥手与 HTTP/1.1 chunked 分块示意图](/images/m02-tcp-handshake-chunked.svg)

这是初学者在网络编程中栽跟头最多的核心概念。**UDP 是数据包协议（你发 3 次 100 字节，对方一定收到 3 个 100 字节的包）；TCP 是字节流协议（你发 3 次，内核可以合并成 1 次送达，也可以把 1 次劈成 10 次送达）**。

在看解析算法和公式之前，我们先用 **3 个具体数字例子** 把“粘包与拆包”彻底看穿：

1. **例子 A（拆包 / Fragmentation）**：服务端调用一次 `send()` 写入一段长度为 `240` 字节的 HTTP 响应（响应头 `140` 字节 + 响应体 `100` 字节）。假设网络路径中发生分片或内核接收缓冲区节奏不齐，客户端第一次 `recv(4096)` 可能只读到 `85` 字节（连响应头都没收全，停在 `Content-Len` 四个字母上），第二次 `recv(4096)` 读到 `120` 字节，第三次才读到最后的 `35` 字节。
2. **例子 B（粘包 / Coalescing）**：在 HTTP/1.1 Keep-Alive 长连接上，服务端连续快速回复了两条响应，第一条总长 `180` 字节，第二条总长 `210` 字节。由于 Nagle 算法与内核缓冲合并，客户端调用一次 `recv(4096)` 直接拿到 `390` 字节——两条完整的响应紧挨着躺在同一个 `bytes` 对象里。如果你直接把这 `390` 字节当成一条响应体返回，第二条响应的 `HTTP/1.1 200 OK` 就会变成第一条响应的垃圾尾巴！
3. **例子 C（Chunked 分块混合切分）**：大模型流式接口返回分块编码数据时，一个合法分块是 `5\r\nhello\r\n`（共 `10` 字节）。但在真实 TCP 流里，客户端完全可能第一次只收到 `3` 字节 `5\r\n`，第二次收到 `2` 字节 `he`，第三次收到 `5` 字节 `llo\r\n`。

由此得出整个应用层网络协议设计的**第一性原理**：

$$
\text{总接收字节数} \ge \text{帧头长度} + \text{载荷长度} \iff \text{可以安全消费一条完整消息}
$$

任何运行在 TCP 之上的协议，都必须在**字节流内部自带定界（Framing）规则**。HTTP/1.1 提供了三种主要定界机制：

- **首部与正文之间**：固定用连续 4 字节 `\r\n\r\n`（十六进制 `0D 0A 0D 0A`）分隔。
- **正文定界方式 1（`Content-Length`）**：预先声明正文的精确**字节数**（注意是字节数，不是字符数！中文 UTF-8 一个字占 3 字节）。
- **正文定界方式 2（`Transfer-Encoding: chunked`）**：当服务端不知道总长度时（例如大模型边推理边吐字），把正文切成若干块，每块格式为 `<十六进制字节长度>\r\n<原始字节>\r\n`，最后以 `0\r\n\r\n` 结束。
- **正文定界方式 3（`Connection: close`）**：一直读到内核返回 EOF（`recv()` 返回空字节 `b""` 或 Node.js 触发 `end` 事件）。

### 1.4 Keep-Alive 与 HTTP 状态码速查

在早期 HTTP/1.0 中，每发一次请求就要做一次三次握手、传几百字节、再四次挥手。如果一个网页有 50 个资源，光握手就要浪费 50 个 RTT（往返时延）。HTTP/1.1 默认开启 **`Connection: keep-alive`**：同一条 TCP 连接在传完第一条响应后不立刻关闭，而是继续复用处理后续请求。这也正是为什么 **Keep-Alive 必须依赖严格的 `Content-Length` 或 `chunked` 定界**——连接不关，就永远等不到 EOF，不靠精确字节数根本不知道上一条响应在哪结束。

大模型 API 网关中最常打交道的状态码语义如下：

| 状态码 | 分类 | 工程语义 | 在 LLM / Agent 系统中的常见触发原因与对策 |
| :---: | :--- | :--- | :--- |
| `200` | 成功 | 请求已成功处理 | 普通 JSON 返回或 `text/event-stream` SSE 流建立成功 |
| `400` | 客户端错误 | 报文语法或参数非法 | JSON 缺括号、模型名不存在、`max_tokens` 超限；**不要重试**，修复请求 |
| `401` | 未认证 | 缺少或无效的身份凭证 | `Authorization: Bearer ...` API Key 缺失、过期或写错 |
| `403` | 已认证但拒绝 | 权限不足 | Key 有效但无权访问目标模型或配额已被冻结 |
| `404` | 未找到 | 资源路径不存在 | Base URL 少写了 `/v1` 或多写了斜杠导致路径拼接错误 |
| `429` | 限流 | 请求频率或 Token 速率超限 | 触发 RPM/TPM 限制；读取 `Retry-After` 头并执行指数退避重试 |
| `500` | 服务端错误 | 服务端内部未捕获异常 | 上游推理进程崩溃；可有限次幂等重试 |
| `503` | 服务不可用 | 暂时过载或维护中 | GPU 队列满载或节点重启；适合熔断切换备用供应商 |

---

## 二、先写“天真版”并亲手跑崩

假设我们想写一个不依赖任何 HTTP 库的极简客户端，直觉上最容易写出下面这种“天真版”代码：发完请求后只调用一次 `recv(4096)`，然后用 `\r\n\r\n` 劈开，把后半段直接当响应体打印出来。

```python
# 天真版（存在致命缺陷）：假设 1 次 recv() 就能拿全 HTTP 响应，且忽略定界
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class SlowChunkedHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        return

    def do_GET(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        self.wfile.flush()
        import time
        time.sleep(0.05)  # 模拟响应头与响应体分两个 TCP 包到达
        msg = "第一段数据".encode("utf-8")
        self.wfile.write(f"{len(msg):x}\r\n".encode("ascii") + msg + b"\r\n")
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()

server = ThreadingHTTPServer(("127.0.0.1", 0), SlowChunkedHandler)
port = server.server_address[1]
t = threading.Thread(target=server.serve_forever, daemon=True)
t.start()

try:
    with socket.create_connection(("127.0.0.1", port), timeout=3.0) as sock:
        sock.sendall(
            f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n".encode("ascii")
        )
        # 致命错误 1：只 recv 一次！
        first_packet = sock.recv(4096)
        head, body = first_packet.split(b"\r\n\r\n", 1)
        print("只读一次得到的响应体:", repr(body))
finally:
    server.shutdown()
    server.server_close()
```

运行这段代码，你会亲眼看到它直接翻车：

```text
只读一次得到的响应体: b''
```

不仅响应体是空的，而且就算你侥幸等了 50ms 一次读全，打印出来的也不是 `第一段数据`，而是混杂着分块长度标记的裸字节：

```text
b'f\r\n\xe7\xac\xac\xe4\xb8\x80\xe6\xae\xb5\xe6\x95\xb0\xe6\x8d\xae\r\n0\r\n\r\n'
```

再看第二个经典翻车现场：**把 `Content-Length` 当成字符数而不是字节数**。当你通过裸 socket 向服务端 POST 一段 JSON：`{"msg":"你好"}` 时，在 JavaScript 里 `body.length` 是 `12`（因为两个汉字算 2 个 UTF-16 代码单元），但在 UTF-8 字节流里它的真实长度是 `16` 字节（每个汉字 3 字节）。服务端严格按照 `Content-Length: 12` 截断，收到的就会变成残缺的 `{"msg":"你`——紧接着直接抛出 `400 Bad Request` JSON 解析失败！

---

## 三、从 V1 → V2 → V3 分步手敲修复

要彻底驯服裸 TCP 字节流，我们把 HTTP/1.1 解析器按三个清晰版本演进：

- **V1（循环读满 + `\r\n\r\n` 首部分离）**：绝不依赖单次 `recv()`，而是循环接收并追加到缓冲区，直到找到 `\r\n\r\n` 并读取到 EOF（仅适用于 `Connection: close`）。
- **V2（精确支持 `Content-Length` 与大小写无关 Header）**：解析状态行和响应头，**按规范将 Header 名称统一转小写**（HTTP 协议规定 `Content-Length`、`content-length`、`CONTENT-LENGTH` 完全等价），然后严格按字节数截取正文，杜绝粘包污染。
- **V3（支持 `Transfer-Encoding: chunked` + chunk extension 兼容 + 双语言实现）**：解析 `<hex-size>[;ext]\r\n<payload>\r\n` 状态机，直到遇到 `0\r\n` 终止块，完美支撑大模型流式传输与 Keep-Alive 长连接复用。

### 3.1 Python 版：裸 `socket` 完整实现

我们仓库中的 `llm-from-scratch/labs/m02_net/net_labs.py` 已经沉淀了经过 pytest 严格验证的 V3 版本核心函数 `raw_tcp_http_get` 与 `_decode_chunked_body`。这里展示其核心解析思路与可以直接独立运行的完整校验脚本：

```python
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

def decode_chunked_body(raw_body: bytes) -> bytes:
    """按 RFC 9112 规则解析 Transfer-Encoding: chunked 字节流。"""
    out = bytearray()
    pos = 0
    total = len(raw_body)
    while pos < total:
        line_end = raw_body.find(b"\r\n", pos)
        if line_end == -1:
            raise ValueError("chunked 解码失败：缺少分块长度行 CRLF")
        size_line = raw_body[pos:line_end].decode("ascii").strip()
        size_token = size_line.split(";", 1)[0].strip()
        chunk_size = int(size_token, 16)
        pos = line_end + 2
        if chunk_size == 0:
            break
        if pos + chunk_size > total:
            raise ValueError("chunked 解码失败：报文体提前截断")
        out.extend(raw_body[pos : pos + chunk_size])
        pos += chunk_size
        if raw_body[pos : pos + 2] != b"\r\n":
            raise ValueError("chunked 解码失败：块数据后缺少 CRLF")
        pos += 2
    return bytes(out)

def raw_http_get(host: str, port: int, path: str = "/", keep_alive: bool = False) -> tuple[int, dict[str, str], bytes]:
    conn_hdr = "keep-alive" if keep_alive else "close"
    req = (
        f"GET {path} HTTP/1.1\r\n"
        f"Host: {host}:{port}\r\n"
        f"Connection: {conn_hdr}\r\n"
        f"Accept: */*\r\n"
        f"\r\n"
    ).encode("ascii")

    buf = bytearray()
    with socket.create_connection((host, port), timeout=5.0) as sock:
        sock.sendall(req)
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf.extend(chunk)

    raw = bytes(buf)
    sep = raw.find(b"\r\n\r\n")
    if sep == -1:
        raise ValueError("缺少 HTTP 首部结束分隔符 CRLFCRLF")

    head_lines = raw[:sep].decode("iso-8859-1").split("\r\n")
    status_code = int(head_lines[0].split(" ", 2)[1])
    headers: dict[str, str] = {}
    for line in head_lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()

    raw_body = raw[sep + 4 :]
    if "chunked" in headers.get("transfer-encoding", "").lower():
        body = decode_chunked_body(raw_body)
    elif "content-length" in headers:
        expected = int(headers["content-length"])
        if len(raw_body) < expected:
            raise ValueError(f"正文被截断：期望 {expected} 字节，实际收到 {len(raw_body)} 字节")
        body = raw_body[:expected]
    else:
        body = raw_body
    return status_code, headers, body
```

注意两个极为关键的工程细节：

1. **HTTP 首部使用 `iso-8859-1` 解码而非 UTF-8**：依据 RFC 9110，HTTP 首部字段历史上以单字节 Latin-1 编码承载，避免偶发的非 UTF-8 首部字节让整个解析器直接崩溃。
2. **`Connection: close` vs 真正支持 Keep-Alive**：上面示例为了简洁在 `recv()` 到 EOF 时才解析。如果服务端开了 Keep-Alive 不主动关连接，循环就会一直卡到超时。真正生产级的 **Keep-Alive 复用解析器** 必须在 `while` 循环里边收边判：一旦 `sep != -1` 且根据 `Content-Length` 凑够字节（或识别出 `chunked` 的 `0\r\n\r\n`），立刻把**多出来的粘包字节留在 `remainder` 缓冲区里**，把当前完整响应交出去，然后用同一条 socket 发下一条请求！

### 3.2 Node.js 裸 `node:net` Keep-Alive 复用解析器

下面我们用 Node.js 的裸 TCP 模块 `node:net` 写一个真正支持**同一条 TCP 连接连续发送两条请求（零二次握手）且完美处理粘包/拆包**的 HTTP/1.1 解析器。保存为临时脚本用 `node --input-type=module` 即可直接运行验证：

```javascript
import net from 'node:net'
import http from 'node:http'

/**
 * 增量解码 HTTP/1.1 chunked body。
 * 若缓冲区尚不完整则返回 null，等待下一个 TCP chunk 到达。
 */
function tryParseChunked(buf) {
  const parts = []
  let pos = 0
  while (pos < buf.length) {
    const lineEnd = buf.indexOf('\r\n', pos)
    if (lineEnd === -1) return null
    const sizeLine = buf.subarray(pos, lineEnd).toString('ascii').trim()
    const sizeHex = sizeLine.split(';', 1)[0].trim()
    const size = Number.parseInt(sizeHex, 16)
    if (Number.isNaN(size) || size < 0) {
      throw new Error(`非法 chunk 长度: ${sizeHex}`)
    }
    pos = lineEnd + 2
    if (size === 0) {
      const endOfTrailers = buf.indexOf('\r\n', pos)
      if (endOfTrailers === -1) return null
      return {
        body: Buffer.concat(parts),
        consumed: endOfTrailers + 2,
      }
    }
    if (pos + size + 2 > buf.length) return null
    parts.push(buf.subarray(pos, pos + size))
    if (buf[pos + size] !== 0x0d || buf[pos + size + 1] !== 0x0a) {
      throw new Error('chunk 末尾缺少 CRLF')
    }
    pos += size + 2
  }
  return null
}

/**
 * 尝试从累积的 Buffer 中消费一条完整的 HTTP/1.1 响应。
 * 返回 { status, headers, body, remainder } 或 null（字节尚不足）。
 */
function tryParseHttpResponse(buf) {
  const sep = buf.indexOf('\r\n\r\n')
  if (sep === -1) return null

  const headText = buf.subarray(0, sep).toString('latin1')
  const lines = headText.split('\r\n')
  const status = Number.parseInt(lines[0].split(' ')[1], 10)
  const headers = {}
  for (let i = 1; i < lines.length; i++) {
    const colon = lines[i].indexOf(':')
    if (colon === -1) continue
    const key = lines[i].slice(0, colon).trim().toLowerCase()
    const val = lines[i].slice(colon + 1).trim()
    headers[key] = val
  }

  const bodyStart = sep + 4
  const afterHead = buf.subarray(bodyStart)
  const te = (headers['transfer-encoding'] ?? '').toLowerCase()

  if (te.includes('chunked')) {
    const parsed = tryParseChunked(afterHead)
    if (!parsed) return null
    return {
      status,
      headers,
      body: parsed.body,
      remainder: afterHead.subarray(parsed.consumed),
    }
  }

  const cl = headers['content-length']
  if (cl !== undefined) {
    const expected = Number.parseInt(cl, 10)
    if (afterHead.length < expected) return null
    return {
      status,
      headers,
      body: afterHead.subarray(0, expected),
      remainder: afterHead.subarray(expected),
    }
  }

  return null
}

// 启动真实本地 HTTP/1.1 Keep-Alive 测试服务（绑定临时端口 0）
const server = http.createServer((req, res) => {
  if (req.url === '/fixed') {
    const body = Buffer.from('你好，定长响应！', 'utf8')
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(body.length),
      Connection: 'keep-alive',
    })
    res.end(body)
  } else if (req.url === '/chunked') {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Transfer-Encoding': 'chunked',
      Connection: 'keep-alive',
    })
    res.write('第一块-')
    setTimeout(() => res.end('第二块中文'), 20)
  } else {
    res.writeHead(404, { 'Content-Length': '0' })
    res.end()
  }
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()

// 在同一条 TCP socket 上连续发 2 条请求（Keep-Alive 复用）
const socket = net.createConnection({ host: '127.0.0.1', port })
let buffer = Buffer.alloc(0)
const responses = []

await new Promise((resolve, reject) => {
  socket.on('error', reject)
  socket.on('connect', () => {
    socket.write(`GET /fixed HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`)
  })
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    let parsed
    while ((parsed = tryParseHttpResponse(buffer)) !== null) {
      responses.push(parsed)
      buffer = parsed.remainder
      if (responses.length === 1) {
        socket.write(`GET /chunked HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`)
      } else if (responses.length === 2) {
        socket.end()
        resolve()
      }
    }
  })
})

console.log('响应 1:', responses[0].status, responses[0].body.toString('utf8'))
console.log('响应 2:', responses[1].status, responses[1].body.toString('utf8'))
console.log('残留字节数:', buffer.length)
server.close()
```

请注意 `while ((parsed = tryParseHttpResponse(buffer)) !== null)` 这行代码——它用**不到 5 行的状态推进**同时根治了拆包（返回 `null` 继续等待）和粘包（消费一条后把 `remainder` 留在 `buffer` 里继续循环检查下一条）。

---

## 四、真实网络 / 字节流观测

不要光凭想象理解 `\r\n\r\n` 和 chunk 十六进制头——我们用一条 Python 单行命令，把真实 HTTP/1.1 响应的**原始十六进制字节（hex dump）和可见 ASCII** 逐行打印出来：

```bash
.venv/bin/python -c '
import socket, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        p = "你好".encode("utf-8")
        self.send_response(200)
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        self.wfile.write(f"{len(p):x}\r\n".encode("ascii") + p + b"\r\n0\r\n\r\n")

srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
with socket.create_connection(("127.0.0.1", port)) as s:
    s.sendall(f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n".encode())
    raw = b"".join(iter(lambda: s.recv(1024), b""))
sep = raw.index(b"\r\n\r\n")
print("=== 响应头边界 8 字节 Hex ===")
print(raw[sep-4:sep+16].hex(" "))
print("=== 完整 Chunked Body repr ===")
print(repr(raw[sep+4:]))
srv.shutdown()
'
```

你会清晰看到类似下面的字节指纹：

- `0d 0a 0d 0a` 就是 `\r\n\r\n`（首部结束标志）。
- 紧随其后的 `36 0d 0a` 就是 ASCII 字符 `'6'` 加 `\r\n`——因为中文 `"你好"` 占 6 个 UTF-8 字节！
- 再往后是 `e4 bd a0 e5 a5 bd`（`"你好"` 的 6 个真实字节），紧接着 `0d 0a`（块结束）和 `30 0d 0a 0d 0a`（`0\r\n\r\n` 整个响应结束）。

当你还想观测真实本机端口和 TCP 状态时，可以在终端使用：

```bash
# macOS / Linux 查看正在监听的 TCP 端口与进程
lsof -iTCP -sTCP:LISTEN -n -P | head -n 20

# 运行仓库里 M02 裸 TCP 测试
.venv/bin/pytest llm-from-scratch/tests/test_env_and_vol1.py -k test_raw_tcp_http -v
```

---

## 五、动手实验与思考题

### 实验 1：亲手触发并诊断 `EADDRINUSE`
1. 启动一个监听 `127.0.0.1:18080` 的临时 Python HTTP 服务：`python3 -m http.server 18080 --bind 127.0.0.1`。
2. 在第二个终端执行相同命令，观察 `OSError: [Errno 48] Address already in use`（Linux 上为 `Errno 98`）。
3. 思考：为什么生产服务的测试套件应该总是绑定端口 `0` 而不是固定端口 `18080`？如果服务端刚重启就报 `Address already in use`，TCP 的哪个状态和哪个 socket 选项（`SO_REUSEADDR`）与此有关？

### 实验 2：给解析器加上「响应体截断与 `Content-Length` 欺骗」排错挑战
一个有 Bug 的服务端声明 `Content-Length: 50`，但只发了 `20` 字节就直接断开了 TCP 连接。
- 检查 `raw_tcp_http_get` 在 `llm-from-scratch/labs/m02_net/net_labs.py` 中的处理：它目前只做了 `body = raw_body[:expected_len]`。请思考：**为什么这种“静默截断”在 LLM Agent 工具调用里极其危险？** 应该怎样修改断言（提示：`if len(raw_body) < expected_len: raise ValueError(...)`）？

### 实验 3：双请求粘包压力测试
修改上面 3.2 节的 Node.js 脚本，把两条 `GET` 请求合并进**同一个** `socket.write(...)`（HTTP Pipelining），并在 `data` 事件里每次只模拟喂给 `tryParseHttpResponse` `1` 个字节，验证它是否依然能准确吐出 2 条完整响应且残留字节数为 `0`。

### 思考题
1. 为什么 HTTP/1.1 规范要求请求头中的 `Host:` 必填？如果同一台服务器 IP 上部署了 20 个不同域名，服务端靠什么区分请求该路由给谁？
2. 当一个 HTTP 响应同时错误地携带了 `Transfer-Encoding: chunked` 和 `Content-Length`，为什么现代网关必须拒绝或优先遵循 `Transfer-Encoding`？（提示：关键词 **HTTP 请求走私 Request Smuggling**。）

---

## 六、大厂高频面试追问 & 前沿拓展

::: details 进阶深潜：大厂底层原理与面试追问（初学可先跳过）

### 6.1 高频面试连环问

1. **面试官：TCP 粘包到底是谁的锅？**
   - 答：TCP 本身没有“包”的概念，它是可靠的**字节流协议**，所谓“粘包/拆包”只是应用层开发者错误地把 TCP 当成消息边界协议造成的错觉。根治办法是在应用层定义帧定界：定长消息、分隔符（如 `\n`、`CRLFCRLF`）或长度前缀（如 HTTP `Content-Length`、`chunked`、Protobuf varint 长度头）。
2. **面试官：为什么客户端断连后要停在 `TIME_WAIT` 等 `2*MSL`，而不是立刻回收端口？**
   - 答：两个原因——（1）保证最后一个 `ACK` 万一丢包时，客户端能重传它，帮服务端正常退出 `LAST_ACK`；（2）让网络中残留的旧连接迟到数据包在 `2*MSL` 内自然消亡，绝不污染随后在相同四元组 `(src_ip, src_port, dst_ip, dst_port)` 上新建的连接。
3. **面试官：在高并发 LLM 网关中，如果短时间大量新建并关闭连接，出现大量 `TIME_WAIT` 耗尽临时端口怎么办？**
   - 答：根本解法是启用 **HTTP Keep-Alive 连接池复用**（避免高频短连接挥手）；其次合理调优连接池大小与空闲超时，让真正发起 `close()` 的一端尽量可控。

### 6.2 与 `my-dsh` 及大模型推理服务的前沿衔接

你刚刚亲手写过的每一行字节流解析逻辑，都在现代大模型基础设施里直接复用：

- **vLLM / SGLang / DeepSeek API 网关**：模型推理服务的输出是实时生成的 Token 流，服务端在发送响应头时不可能预先知道总共会生成 50 个还是 2000 个 Token，因此**强制使用 `Transfer-Encoding: chunked` 配合 SSE 推送**。如果代理层（如 Nginx）没有关闭 `proxy_buffering off`，代理层会攒够几 KB 再转发，用户就会感觉到首字延迟（TTFT）剧烈抖动甚至“卡死后突然一整段蹦出来”。
- **Agent 客户端与 `my-dsh` 网络层**：在后续卷五搭建 `my-dsh` 的模型网关与 MCP HTTP 传输层时，我们需要精确区分 `400`（立即失败不重试）、`429`（读取 `Retry-After` 退避）、`503`（故障转移至备用模型路由），并正确管理 Keep-Alive 连接池与 `AbortSignal` 取消语义——一旦用户按下 `Ctrl+C`，立刻销毁底层 socket 终止上游推理计费。

:::
