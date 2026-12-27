# 2.2 UTF-8 位级切包、SSE 与 NDJSON

::: tip 零基础导读：这一篇只讲 1 个核心问题
**这一篇只解决一件事：为什么大模型一个字一个字往外吐中文时，有时会突然蹦出乱码 `` 或半截 JSON，以及怎么彻底治好它。** 记住核心方法：先用“有记忆”的增量解码器攒齐一个汉字的字节，再用空行切分 SSE 事件。文末的 `进阶深潜` 折叠块（面试追问与流式网关细节）是选读内容，初学时可以直接跳过。
:::

上一节我们打通了裸 TCP 字节流和 HTTP/1.1 分块定界。但在真实的大模型对话应用里，刚解决完“怎么收齐 HTTP 字节”，紧接着就会撞上第二个让人抓狂的灵异 Bug：**控制台流式打字打着打着，突然蹦出一个刺眼的黑底白字问号 `�`（Unicode 替换字符 U+FFFD）**，或者某一条 JSON 流式事件直接报 `SyntaxError: Unexpected end of JSON input`！

原因非常纯粹：**TCP 分片只认字节，不认字符，更不认 JSON 括号。** 一个中文汉字在 UTF-8 里占 3 个字节，一个 Emoji 占 4 个字节。如果一个 3 字节汉字的前 2 个字节留在上一个 TCP 包结尾，最后 1 个字节掉进下一个 TCP 包开头，谁敢直接对每个 chunk 调用 `chunk.decode("utf-8")` 或 `chunk.toString("utf8")`，谁就一定会亲手制造乱码。

本节我们从位级（bit-level）彻底拆解 UTF-8 编码，亲手把汉字「你」劈成两半制造乱码，再用增量解码器根治它；接着手写生产级 **SSE（Server-Sent Events）状态机**，并对比 **NDJSON、SSE、WebSocket 与双向 RPC** 的工业级选型矩阵。

![TCP 字节流、UTF-8 跨包切分与 SSE 状态机全景图](/images/m02-tcp-http-utf8-sse.svg)

---

## 一、生活直觉与第一性原理

### 1.1 位级拆解 UTF-8：为什么它能“自同步”？

计算机只存 `0` 和 `1`。早期英文世界用 ASCII，一个字节（8 bit）只用低 7 位就装下了 128 个英文字母和符号。但全世界的汉字、日文、阿拉伯文和 Emoji 加起来超过十几万个字符（Unicode 码点范围 `U+0000` 到 `U+10FFFF`）。如果所有字符都定长 4 字节（UTF-32），纯英文代码和网页的流量与硬盘体积会立刻膨胀 4 倍。

Ken Thompson 和 Rob Pike 设计的 **UTF-8 变长前缀编码** 是工程美学巅峰——它在每个字节的**最高几位**盖了一个“身份印章”，让解码器一眼就能看出：这个字节是单字节字符，还是某个多字节字符的开头（首字节），还是中间续字节（Continuation Byte）！

| 字节数 | 码点范围 | 位模式（`x` 填充有效码点位） | 首字节十六进制范围 | 典型字符 |
| :---: | :--- | :--- | :---: | :--- |
| 1 字节 | `U+0000` – `U+007F` | `0xxxxxxx` | `0x00` – `0x7F` | `'A'`, `'\n'`, `' '` |
| 2 字节 | `U+0080` – `U+07FF` | `110xxxxx 10xxxxxx` | `0xC2` – `0xDF` | `'é'`, `'α'` |
| 3 字节 | `U+0800` – `U+FFFF` | `1110xxxx 10xxxxxx 10xxxxxx` | `0xE0` – `0xEF` | `'你'`, `'中'`, `'。'` |
| 4 字节 | `U+10000` – `U+10FFFF` | `11110xxx 10xxxxxx 10xxxxxx 10xxxxxx` | `0xF0` – `0xF4` | `'🚀'`, `'😄'` |

在看一般规律前，我们先纸上手算 **3 个具体数字例子**：

1. **例子 1（1 字节 ASCII `'A'`，码点 `U+0041` = 65）**：二进制是 `1000001`（7 位），直接塞进模板 `0xxxxxxx`，得到 `01000001` = 十六进制 **`0x41`**。所有老 ASCII 文件天然就是合法 UTF-8，零迁移成本！
2. **例子 2（3 字节中文 `'你'`，码点 `U+4F60` = 20320）**：先把 `0x4F60` 写成 16 位二进制：
   `0100 1111 0110 0000`
   按照 3 字节模板 `1110xxxx 10xxxxxx 10xxxxxx`，从左到右切出 `4` 位 + `6` 位 + `6` 位：
   - 第 1 字节：`1110` + `0100` = `11100100` = **`0xE4`**
   - 第 2 字节：`10` + `111101` = `10111101` = **`0xBD`**
   - 第 3 字节：`10` + `100000` = `10100000` = **`0xA0`**
   所以中文字符「你」在网络上的真实字节永远是 **`E4 BD A0`**。
3. **例子 3（4 字节 Emoji `'🚀'`，码点 `U+1F680`）**：写成 21 位二进制 `00001 111101 101000 00000`（按 `3+6+6+6` 切分），套入 4 字节模板 `11110xxx 10xxxxxx 10xxxxxx 10xxxxxx`，得到 **`F0 9F 9A 80`**。

仔细观察你会发现一个惊人的性质：**任何续字节都以 `10` 开头（十六进制 `0x80`～`0xBF`），永远不可能与首字节或 ASCII 冲突！** 因此哪怕你在日志流中间随便跳到一个位置，只要往后跳几个 `10xxxxxx` 续字节，立刻就能重新对齐到下一个完整字符边界——这就是 UTF-8 著名的**自同步性（Self-Synchronization）**。

也正因如此，当解码器只收到「你」的前两个字节 `E4 BD` 时，它**明确知道**还差 1 个续字节（`1110` 开头宣告后面必须跟 2 个 `10` 续字节）。此时它面临两个选择：
- **天真解码（无状态）**：立刻判死刑，把 `E4 BD` 输出成 `�`（或抛出 `UnicodeDecodeError`），等下一个包单独收到 `A0` 时，因为 `A0` 是孤儿续字节，再输出一个 `�`——一个好端端的「你」变成两个乱码 `��`！
- **增量解码（有状态）**：把还没凑齐的 `E4 BD` 暂存在内部小口袋里，先输出空字符串；等下一个 TCP 包把 `A0` 送过来，拼成 `E4 BD A0` 再一次性吐出完美的 `'你'`！

### 1.2 SSE（Server-Sent Events）的极简协议结构

![HTTP 与流式字节解析全景示意图](/images/zero-http-and-stream-anatomy.svg)

大模型 API（OpenAI、DeepSeek、Anthropic）流式返回 Token 时，几乎全行业都选择了 **SSE（`Content-Type: text/event-stream`）**。它的本质极其朴素：在一条长 HTTP 响应上，用**纯文本行 + 空行**切分事件：

- **注释 / 心跳行**：以冒号 `:` 开头（例如 `: keep-alive` 或 `: heartbeat`），解析器直接忽略，用来防止中间代理因长时间无数据而掐断空闲 TCP 连接。
- **字段行**：格式为 `field: value`（若冒号后紧跟一个空格，按 WHATWG 规范剥离该**单个**前导空格，保留其余空格）。核心字段有三个：
  - `event:` 事件类型名称（省略时默认为 `message`）；
  - `id:` 事件序号（浏览器重连时会自动在请求头带上 `Last-Event-ID`）；
  - `data:` 负载内容。如果一条事件有多行 `data:`，解析器**必须用 `\n` 拼接它们**。
- **事件结束边界**：一个空行（即 `\n\n` 或 `\r\n\r\n`）触发事件派发。

---

## 二、先写“天真版”并亲手跑崩

下面我们写一段极短的 Python 和 Node.js 代码，亲手把中文字符「你」（`E4 BD A0`）劈在两个 TCP chunk 之间，复现乱码与崩溃。

```python
# 天真版：逐块调用 bytes.decode('utf-8')，遇到跨分片多字节字符当场崩溃
raw = "你好世界".encode("utf-8")
# 「你」= E4 BD A0，故意在索引 2 处劈成两半
chunk1 = raw[:2]   # b'\xe4\xbd'
chunk2 = raw[2:]   # b'\xa0\xe5\xa5\xbd...'

print("chunk1 hex:", chunk1.hex(" "))
print("chunk2 hex:", chunk2.hex(" "))

try:
    bad = chunk1.decode("utf-8") + chunk2.decode("utf-8")
    print("解码结果:", bad)
except UnicodeDecodeError as exc:
    print("严格模式直接崩了:", exc)

# 更隐蔽的坑：有人图省事加 errors='replace'，把崩溃藏成了静默数据损坏！
silent_corrupt = chunk1.decode("utf-8", errors="replace") + chunk2.decode("utf-8", errors="replace")
print("replace 模式静默变乱码:", silent_corrupt)
```

运行输出：

```text
chunk1 hex: e4 bd
chunk2 hex: a0 e5 a5 bd e4 b8 96 e7 95 8c
严格模式直接崩了: 'utf-8' codec can't decode bytes in position 0-1: unexpected end of data
replace 模式静默变乱码: ��好世界
```

在 Node.js 里更坑——`Buffer.toString('utf8')` **默认就是 replace 行为**，连异常都不抛，直接把「你」静默变成两个 `�`：

```javascript
const raw = Buffer.from('你好世界', 'utf8')
const chunk1 = raw.subarray(0, 2) // <Buffer e4 bd>
const chunk2 = raw.subarray(2)    // <Buffer a0 e5 a5 bd ...>
console.log('Node 天真拼接:', chunk1.toString('utf8') + chunk2.toString('utf8'))
// 输出: ��好世界
```

第二个天真版崩溃发生在 **SSE 切行** 上：很多人写 `for (const line of chunk.toString().split('\n\n'))`。这在测试环境里偶尔能跑通，但一上真实网络就会在三种情况全军覆没：
1. 服务端使用的是 Windows / HTTP 规范常见的 `\r\n\r\n` 而不是 `\n\n`；
2. 一条 `data: {"delta":"hello"}\n\n` 正好被 TCP 劈在 `{"del` 和 `ta":"hello"}\n\n` 中间；
3. 一条事件里包含多行 `data:` 或开头夹杂 `: heartbeat` 心跳注释。

---

## 三、从 V1 → V2 → V3 分步手敲修复

我们按三步把流式 UTF-8 与 SSE 状态机彻底打磨到生产级：

- **V1（增量 UTF-8 解码）**：Python 用标准库 `codecs.getincrementaldecoder("utf-8")()`，Node.js / 浏览器用 Web 标准 `new TextDecoder("utf-8", { fatal: false })` 并传入 `{ stream: true }`。记住：**流结束时必须再 flush 一次**（Python 传 `final=True`，JS 调用无参 `decoder.decode()`），才能把滞留的非法尾字节清空。
- **V2（跨块行缓冲 + CRLF/LF 归一化）**：维护一个 `textBuffer` 字符串，只不断提取完整行（找到 `\n` 就切出一行并去掉末尾可选的 `\r`），永远不假设当前 chunk 里有完整事件。
- **V3（完整 SSE 协议状态机）**：精确实现 `event:`、`id:`、多行 `data:` 用 `\n` 拼接、`:` 注释跳过、冒号后仅剥离**一个**前导空格，以及流结束时的尾事件收口。

### 3.1 Python 版：增量解码与 SSE 状态机

在仓库 `llm-from-scratch/labs/m02_net/net_labs.py` 中，`incremental_utf8_decode` 和 `parse_sse_stream` 就是这套 V3 设计的标准实现。我们可以用单字节极限切分来验证它的健壮性：

```python
import codecs
from dataclasses import dataclass
from typing import Iterable

@dataclass(frozen=True)
class SseEvent:
    data: str
    event: str | None = None
    id: str | None = None

def parse_sse_chunks(chunks: Iterable[bytes]) -> list[SseEvent]:
    decoder = codecs.getincrementaldecoder("utf-8")()
    text_buffer = ""
    events: list[SseEvent] = []
    cur_event: str | None = None
    cur_id: str | None = None
    data_lines: list[str] = []

    def dispatch() -> None:
        nonlocal cur_event, cur_id, data_lines
        if data_lines:
            events.append(SseEvent(data="\n".join(data_lines), event=cur_event, id=cur_id))
        cur_event = None
        cur_id = None
        data_lines = []

    def handle_line(line: str) -> None:
        nonlocal cur_event, cur_id
        if line == "":
            dispatch()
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
            cur_event = value
        elif field == "id":
            cur_id = value
        elif field == "data":
            data_lines.append(value)

    def drain(final: bool = False) -> None:
        nonlocal text_buffer
        while (idx := text_buffer.find("\n")) != -1:
            line = text_buffer[:idx]
            text_buffer = text_buffer[idx + 1 :]
            if line.endswith("\r"):
                line = line[:-1]
            handle_line(line)
        if final and text_buffer:
            tail = text_buffer[:-1] if text_buffer.endswith("\r") else text_buffer
            text_buffer = ""
            handle_line(tail)
            dispatch()

    for chunk in chunks:
        if chunk:
            text_buffer += decoder.decode(chunk, final=False)
            drain(final=False)
    text_buffer += decoder.decode(b"", final=True)
    drain(final=True)
    dispatch()
    return events

# 极限测试：把含 CRLF、心跳、中文、Emoji 的 SSE 流按 1 字节逐个送入！
payload = (
    ": keep-alive\r\n\r\n"
    "id: 101\r\n"
    "event: token\r\n"
    "data: 你好\r\n"
    "data: 🚀大模型\r\n\r\n"
    "data: [DONE]\n\n"
).encode("utf-8")

one_byte_stream = [payload[i : i + 1] for i in range(len(payload))]
for ev in parse_sse_chunks(one_byte_stream):
    print(ev)
```

### 3.2 Node.js / TypeScript 版：`TextDecoder({ stream: true })`

在 Node.js 20+ 与所有现代浏览器中，原生的 `TextDecoder` 同样内置了状态机：

```javascript
/**
 * 生产级增量 SSE 解析器（兼容 UTF-8 跨分片切包、CRLF/LF、多行 data 与心跳注释）。
 */
export function createSseParser(onEvent) {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let eventName = null
  let eventId = null
  let dataLines = []

  function dispatch() {
    if (dataLines.length > 0) {
      onEvent({
        event: eventName ?? 'message',
        id: eventId,
        data: dataLines.join('\n'),
      })
    }
    eventName = null
    eventId = null
    dataLines = []
  }

  function processLine(rawLine) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      dispatch()
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    let field, value
    if (colon === -1) {
      field = line
      value = ''
    } else {
      field = line.slice(0, colon)
      value = line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
    }
    if (field === 'event') eventName = value
    else if (field === 'id') eventId = value
    else if (field === 'data') dataLines.push(value)
  }

  function drain(final = false) {
    let idx
    while ((idx = buffer.indexOf('\n')) !== -1) {
      processLine(buffer.slice(0, idx))
      buffer = buffer.slice(idx + 1)
    }
    if (final && buffer.length > 0) {
      processLine(buffer)
      buffer = ''
      dispatch()
    }
  }

  return {
    push(chunk) {
      buffer += decoder.decode(chunk, { stream: true })
      drain(false)
    },
    end() {
      buffer += decoder.decode()
      drain(true)
      dispatch()
    },
  }
}

// 验证把 3 字节「你」和 4 字节「🚀」按单字节切分
const sample = Buffer.from('event: delta\r\ndata: 你好🚀\r\n\r\n', 'utf8')
const events = []
const parser = createSseParser((ev) => events.push(ev))
for (let i = 0; i < sample.length; i++) {
  parser.push(sample.subarray(i, i + 1))
}
parser.end()
console.log(events)
```

### 3.3 工业级选型矩阵：NDJSON vs SSE vs WebSocket vs 双向 RPC

到了架构师层面，面试和设计评审最常问的问题不是“SSE 怎么写”，而是“**什么时候该选 SSE，什么时候该选 NDJSON、WebSocket 或双向 RPC？**”。下表给出清晰的工程选型依据：

| 协议 | 方向性 | 底层承载 | 浏览器原生支持 | 自动重连 / 代理穿透 | 最佳工业场景 |
| :--- | :---: | :--- | :---: | :---: | :--- |
| **SSE** (`text/event-stream`) | 服务端 → 客户端（单向流） | 标准 HTTP/1.1 或 HTTP/2 | 原生 `EventSource`（注：不支持自定义 Header/POST，LLM 通常用 `fetch` 读流） | 极佳（原生 `Last-Event-ID`，HTTP 代理友好） | LLM Token 流式输出、日志推送、任务状态订阅 |
| **NDJSON**（每行一个 JSON） | 单向或双向管道 | HTTP 流 / `stdin-stdout` / 本地文件 | 需手写增量行切分 | 依赖上层传输 | MCP stdio 通信、CLI 批处理日志、JSONL 事件溯源账本 |
| **WebSocket** | 真正全双工双向 | HTTP `Upgrade` 切换为独立帧协议 | 原生 `WebSocket` | 一般（需自建心跳、重连、鉴权及 Nginx 特殊配置） | 实时语音对话、协作白板、高频双向终端 (`node-pty`) |
| **双向 RPC**（gRPC / Connect / Typert RPC） | 强类型请求/响应 + 流 | HTTP/2 或 WebSocket | 需 SDK / 生成代码 | 完善（自带流控、截止时间、错误码规范） | 微服务内部通信、IDE 插件与内核、多端共享强类型 Agent 协议 |

**架构师口诀**：如果只是“发一次 Prompt，流式收回答”，**无脑选 SSE**，不要为了显得高级强上 WebSocket（会白白增加连接状态管理、断线重连和代理穿透复杂度）；如果是本机进程间管道（`stdin/stdout`）或落盘审计日志，**选 NDJSON/JSONL**；只有当你真的需要毫秒级双向抢话（如实时语音打断、交互式 PTY 终端键盘回显）时，才启用 **WebSocket 或强类型双向 RPC**。

---

## 四、真实网络 / 字节流观测

我们来亲眼看一看 `codecs.getincrementaldecoder("utf-8")` 在单字节推进时，每一步吐出的字符和内部缓冲行为，以及用 pytest 验证仓库真实测试：

```bash
.venv/bin/python -c '
import codecs
raw = "你🚀".encode("utf-8")
dec = codecs.getincrementaldecoder("utf-8")()
for i in range(len(raw)):
    b = raw[i:i+1]
    out = dec.decode(b, final=False)
    print(f"步 {i}: 收到字节 0x{b.hex()} -> 立刻输出 {out!r}")
print("结束 flush ->", repr(dec.decode(b"", final=True)))
'
```

你会看到如下极其直观的字节对齐过程：

```text
步 0: 收到字节 0xe4 -> 立刻输出 ''
步 1: 收到字节 0xbd -> 立刻输出 ''
步 2: 收到字节 0xa0 -> 立刻输出 '你'
步 3: 收到字节 0xf0 -> 立刻输出 ''
步 4: 收到字节 0x9f -> 立刻输出 ''
步 5: 收到字节 0x9a -> 立刻输出 ''
步 6: 收到字节 0x80 -> 立刻输出 '🚀'
结束 flush -> ''
```

接着运行仓库测试，验证多字节跨分片切包与 SSE CRLF 混合解析：

```bash
.venv/bin/pytest llm-from-scratch/tests/test_env_and_vol1.py -k test_split_multibyte_utf8_and_sse_stream -v
```

---

## 五、动手实验与思考题

### 实验 1：手算你的名字的 UTF-8 字节
挑选一个汉字和一个 Emoji，用 Python 的 `hex(ord(ch))` 查出码点，然后**先不看电脑结果**，在草稿纸上按照 `1110xxxx 10xxxxxx 10xxxxxx` 或 `11110xxx ...` 手动填出每个字节的十六进制，最后用 `ch.encode("utf-8").hex(" ")` 核对答案。

### 实验 2：修复一个“会吞掉空格”的 SSE 排错挑战
假设服务端发来一行 `data:   缩进代码`（冒号后面有 **3** 个空格，这是大模型流式输出 Python 代码缩进时极其常见的真实场景！）。
- 错误写法：`line.split(":", 1)[1].strip()`——这会把代码缩进全吃掉，让 Python 缩进彻底错乱！
- 正确写法：只剥离冒号后的**单个**前导空格（`if value.startswith(" "): value = value[1:]`），保留剩下 2 个空格。请在你自己写的解析器里测试这一行，确保输出是 `"  缩进代码"`。

### 实验 3：测测 `EventSource` 和 `fetch` 流式读取的差异
为什么几乎所有 LLM 前端（ChatGPT、DeepSeek Web、Claude）都不用浏览器原生的 `new EventSource("/v1/chat/completions")`，而是自己用 `fetch` 拿 `ReadableStream` + `TextDecoder` 写 SSE 解析器？（至少列出 3 个原因：HTTP 方法只支持 `GET`、不支持自定义 `Authorization` Header、无法携带大 JSON `POST` 请求体。）

### 思考题
1. 如果 SSE 服务端在流中途发送了一条只包含 `data: [DONE]` 的消息，但**忘记在末尾补空行 `\n\n`** 就直接关闭了连接，我们的解析器应该怎么处理？
2. 为什么 UTF-8 协议明确禁止“过长编码”（Overlong Encoding，例如把 ASCII `'A'` 强行用 2 字节模板 `11000001 10000001` 表示）？这会带来什么安全漏洞？（提示：绕过路径安全检查 `../`！）

---

## 六、大厂高频面试追问 & 前沿拓展

::: details 进阶深潜：大厂底层原理与面试追问（初学可先跳过）

### 6.1 高频面试连环问

1. **面试官：为什么 JSON 里面出现 `{"text":"你"}` 跨包切分后，用 `TextDecoder({ stream: true })` 不会乱码，但 `JSON.parse` 还是会报错？**
   - 答：`TextDecoder` 解决的是**字节 → 字符**层的边界问题；`JSON.parse` 面对的是**字符 → 消息**层的边界问题。两者是独立分层：先用增量解码器把字节流安全变成字符流，再用协议定界（SSE 的 `\n\n` 或 NDJSON 的 `\n`）切出完整一帧，最后才对完整帧调用 `JSON.parse`。
2. **面试官：流式输出 Python 代码时，最容易踩的 SSE 解析 Bug 是什么？**
   - 答：对 `data:` 后的值误用 `.trim()` / `.strip()` 导致缩进丢失；或者忽略了多行 `data:` 必须用 `\n` 拼接；或者未把 `\r\n` 行尾的 `\r` 剥离干净导致 `JSON.parse` 或字符串比对偶发异常。
3. **面试官：如果客户端断开后重新连接大模型对话流，如何避免重复消费或漏掉 Token？**
   - 答：依托 SSE 的 `id:` 字段记录单调递增的事件序号（Event Sequence ID），重连时在请求头携带 `Last-Event-ID`，服务端从事件日志（Event Log）中按序号断点续传。

### 6.2 与 `my-dsh` 及大模型推理服务的前沿衔接

在真实的大模型推理与 Agent 系统中，**字节流安全解码 + 严格事件帧解析** 是稳定性生命线：

- **Token 流与 Tool Call 增量拼装**：OpenAI / DeepSeek 兼容流式响应中，一次函数调用的参数会被拆成几十个 SSE 事件逐片段推送（如 `{"pa`, `th":"src/`, `app.ts"}`）。前端和 `my-dsh` 核心层必须先经过**无损增量 UTF-8 解码 + SSE 状态机**，再把 `tool_calls[].function.arguments` 按索引累积起来，等 `finish_reason === "tool_calls"` 后才能统一解析并执行工具。
- **推理服务中的心跳保活**：当 DeepSeek 等推理模型进行长链条思考（Prefill 超长上下文或复杂推理阶段）时，首字或中间可能安静数十秒。推理网关必须定时发出 `: keep-alive\n\n` 心跳注释，否则公司内网负载均衡或 Cloudflare 会在 60 秒后直接切断连接。

:::
