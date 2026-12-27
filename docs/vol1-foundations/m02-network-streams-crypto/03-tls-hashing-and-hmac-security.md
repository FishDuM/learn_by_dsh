# 2.3 TLS 1.3、SHA-256 与 HMAC 抗时序攻击

::: tip 零基础导读：这一篇只讲 1 个核心问题
**这一篇只解决一件事：代码连上公网后，怎么保证密钥不被偷看、文件不被掉包、回调签名不被黑客一点点“试出来”。** 你不需要先学高等数论，只要记住三个直觉——TLS 靠“先用锁箱换钥匙再快速加密”，SHA-256 是内容指纹，HMAC 验签一定要看原始字节并等时比较。文末的 `进阶深潜` 折叠块（面试连环问与长度扩展攻击）是选读内容，初学时可以直接跳过。
:::

前两节我们打通了明文 TCP 字节流和流式 UTF-8/SSE 解析。但只要你的代码离开 `127.0.0.1` 连上公网（哪怕只是调一次 `https://api.deepseek.com` 或接收一个 GitHub Webhook），就会立刻面对三个生死攸关的信任问题：

1. **保密与身份**：我在咖啡馆 Wi-Fi 发出的 API Key 和 Prompt，会不会被旁边的路由器偷看或掉包？我连的到底是不是真正的 `api.deepseek.com`？——由 **TLS 1.3** 解决。
2. **内容完整性与去重**：怎么用一串极短的“指纹”唯一代表一张 4GB 的模型权重文件或一条缓存记录，只要改了 1 个 bit，指纹就面目全非？——由 **SHA-256** 解决。
3. **来源认证与防篡改、防侧信道**：我的 Webhook 服务收到一条声称来自 Stripe 或 GitHub 的 POST 请求，怎么确认它确实出自对方且一字节没被改过，同时还不让黑客通过“测量验签耗时差了几纳秒”就把我的密钥一字节一字节偷走？——由 **HMAC-SHA256 + 恒定时间比较** 解决。

![HMAC 原始字节验签与时序侧信道攻击对比图](/images/m02-hmac-timing-attack.svg)

---

## 一、生活直觉与第一性原理

### 1.1 TLS 1.3 握手：为什么非对称和对称加密缺一不可？

![TLS 1.3 握手流程与 SHA-256 内容寻址存储示意图](/images/m02-tls-handshake-cas.svg)

很多人误以为 HTTPS 是“全程用公钥/私钥（非对称加密）传数据”。事实上，非对称加密（如 RSA、ECDSA、X25519）数学计算极其昂贵，比对称加密（如 AES-256-GCM、ChaCha20-Poly1305）慢上百倍！如果大模型推理的每个字节都用非对称加密，光加解密就把 CPU 烧干了。

因此，**TLS 1.3** 采用最聪明的**混合加密架构**：

1. **第一步（非对称密钥交换 + 身份验证）**：双方使用 **ECDHE（临时椭圆曲线迪菲-赫尔曼）** 在公开信道上各自亮出一段“公开数字”，仅凭 **1 个 RTT** 就在本地各自算出了**一模一样的对称会话密钥（Session Key）**——偷听者即使截获全部公开流量，也绝对算不出这把密钥！
2. **第二步（CA 证书链确认身份）**：光有加密还不够——万一咖啡馆路由器和你做了密钥交换呢（中间人攻击）？服务端会把它的数字证书发给你。你的操作系统和浏览器内置了一份受信任的**根证书颁发机构（Root CA）名单**。如果服务端证书确实由受信任 CA 逐级签名、域名匹配、且在有效期内，客户端就确认：“对面真是 `api.deepseek.com`！”
3. **第三步（对称 AEAD 高速加密通信）**：接下来所有 HTTP 头、JSON 请求和 SSE Token 流，全部改用刚刚协商好的**对称 AEAD（带关联数据的认证加密）**算法高速传输——既保密，又防篡改（哪怕翻转密文里的 1 个 bit，认证标签都会立刻报错拒收）。

这也顺便解开了无数新手在 macOS 上遇到的经典噩梦：为什么浏览器打开 `https://...` 一切正常，终端里的 **`curl` 也正常，但官网安装包安装的 Python 却报 `SSL: CERTIFICATE_VERIFY_FAILED`？**
- 原因很简单：浏览器走系统钥匙串（Keychain）里的根 CA 列表，而某些独立分发的 Python 发行版不自动读取 macOS 系统钥匙串，自带的证书路径又是空的（直到你运行 `Install Certificates.command` 或配置 `certifi` / `SSL_CERT_FILE` 环境变量指向 CA 根证书包）。绝不要因为报错就在代码里写 `verify=False`——那等于亲手拆掉 HTTPS 的防盗门！

### 1.2 SHA-256 雪崩效应与内容寻址存储（CAS）

**SHA-256** 是一种密码学哈希函数：无论你输入 `1` 字节还是 `100GB` 文件，它都输出一个固定 **`256 bit`（`32` 字节，写作 `64` 个十六进制字符）** 的摘要。它具备三大工程特性：
- **单向性**：从摘要反推不出原文。
- **抗碰撞性**：在人类宇宙寿命内几乎不可能找到两个不同输入产生相同的 SHA-256。
- **雪崩效应（Avalanche Effect）**：原文哪怕只改动 `1` 个 bit，输出摘要里平均约 **50%（128 位）** 的比特都会彻底翻转，毫无规律可言。

这催生了 Git、Docker 和大模型权重缓存最核心的架构：**内容寻址存储（Content-Addressable Storage, CAS）**。不再用“文件名”当钥匙，而是直接用“内容的 SHA-256 哈希”当路径（例如 `.cache/blobs/ab/cd1234...`）。如果 100 个用户上传了同一张图片或同一个附件，哈希完全一样，磁盘上天然只存 1 份，且读出来重算一次哈希就能 100% 验证文件没被静默损坏！

### 1.3 为什么直接用 `===` 比较签名会泄密？先看 3 个数字例子

在写验证公式前，我们先用 **3 个具体数字例子** 看穿**时序侧信道攻击（Timing Side-Channel Attack）**：

假设正确签名的前 4 个十六进制字符是 `"a9f3"`，黑客想猜出它，于是发来 16 次请求分别试探第 1 位为 `0`～`f`：

1. **例子 1（猜错第 1 位：`0000` vs `a9f3`）**：天真循环 `a === b` 在索引 `i = 0` 就发现 `'0' !== 'a'`，立刻 `return false`。实际只比较了 **1 次**，假设耗时 **`100 ns`**。
2. **例子 2（猜对第 1 位：`a000` vs `a9f3`）**：索引 `i = 0` 相等，继续比到 `i = 1` 才发现 `'0' !== '9'` 并返回。实际比较了 **2 次**，耗时变成 **`120 ns`**。黑客给每个候选值发 10,000 次请求取平均/中位数，只要 `'a'` 的耗时比其他 15 个字符稳定高出一点点，**第 1 位就破译了！**
3. **例子 3（依次逐位破译全长 `L` 的签名）**：如果签名长度是 `32` 字节（十六进制 `64` 字符），暴力穷举需要尝试 $16^{64} \approx 1.15 \times 10^{77}$ 次（宇宙毁灭也算不完）；但在**逐字节提前返回**的时序侧信道下，黑客只需每位试 16 种可能，最坏尝试次数骤降为：

$$
T_{\text{timing}} = 64 \times 16 = 1024 \text{ 次（而不是 } 16^{64} \text{ 次！）}
$$

**从宇宙级算力壁垒，直接崩塌成 1024 次普通 HTTP 请求！** 这就是密码学工程的一条铁律：**任何秘密值（HMAC 签名、API Token、密码哈希）的比对，必须使用恒定时间（Constant-Time）算法——无论在第 0 位还是最后一位出错，CPU 执行的循环次数和指令数必须完全一致！**

实现原理可以用极简的一行按位异或（XOR）+ 按位或（OR）直觉来理解：

$$
\text{diff} = \bigoplus_{i=0}^{n-1} \text{or\_acc}(a_i \oplus b_i) \implies \text{equal} \iff (\text{diff} == 0)
$$

（在真实实现里，先用 `diff |= a[i] ^ b[i]` 把所有位置的差异全部累计起来，**绝不中途 `return` 或 `break`**，直到循环彻底跑完才检查 `diff === 0`。）

---

## 二、先写“天真版”并亲手跑崩

真实工程里，关于 Webhook HMAC 验签有两个**连大厂资深工程师都经常踩进去的坑**。我们现在亲手把它们两个都写崩！

### 坑 1：对 `JSON.stringify(JSON.parse(raw))` 验签，而不是对原始 `Buffer` 验签！

很多 Web 框架（如 Express）默认会挂一个全局 JSON 解析中间件 `app.use(express.json())`，把 HTTP 原始请求体字节流 `rawBody` 读完扔掉，只把解析后的 JS 对象 `req.body` 留给你的路由。于是开发者顺手写 `hmac(secret, JSON.stringify(req.body))` 去验签——**哪怕黑客一个字都没改，验签也必定 100% 失败！**

```javascript
import crypto from 'node:crypto'

const secret = 'whsec_demo_secret'
// 发送方发送的原始 HTTP 请求体字节（注意冒号后的空格和字段顺序）
const rawPayload = Buffer.from('{\n  "type": "push",\n  "id": 42\n}', 'utf8')
const senderSig = crypto.createHmac('sha256', secret).update(rawPayload).digest('hex')

// 接收方天真地先 JSON.parse 再 JSON.stringify 重新计算 HMAC
const parsedObj = JSON.parse(rawPayload.toString('utf8'))
const reserialized = JSON.stringify(parsedObj)
const receiverSigNaive = crypto.createHmac('sha256', secret).update(reserialized).digest('hex')

console.log('原始字节 :', JSON.stringify(rawPayload.toString('utf8')))
console.log('重序列化 :', JSON.stringify(reserialized))
console.log('发送方签名:', senderSig)
console.log('天真版签名:', receiverSigNaive)
console.log('是否一致  :', senderSig === receiverSigNaive)
```

输出一目了然：`false`！仅仅因为少了换行符和缩进空格，SHA-256 的雪崩效应就把整串 64 位签名变得面目全非。**字段顺序变化、Unicode 转义差异（`\u4f60` vs `你`）、数字格式差异（`1.0` vs `1`）同样会 100% 击穿验签。** 唯一正确的做法是：**保存并验签未经任何修改的原始 `Buffer` / `bytes`！**

### 坑 2：使用普通字符串 `===` 逐字符早期返回验签

下面写一段天真比较函数，并在本地亲手演示它确实存在可测量的耗时差异：

```python
def naive_eq(a: str, b: str) -> bool:
    if len(a) != len(b):
        return False
    for x, y in zip(a, b):
        if x != y:
            return False  # 致命缺陷：一旦不等立刻提前返回！
    return True
```

如果 `a` 是 `"a" * 50000`（为了放大纳秒差异便于肉眼观测，这里拉长样本），比较 `"b" + "a" * 49999` 只需走 `1` 次循环，而比较 `"a" * 49999 + "b"` 要走 `50000` 次循环——两者的耗时差不是几个纳秒，而是几百倍！

---

## 三、从 V1 → V2 → V3 分步手敲修复

- **V1（正确使用 SHA-256 与 HMAC-SHA256）**：绝不要自己发明“把密钥拼接在消息前面做 `SHA256(secret + message)`”的土法签名！那种写法在 SHA-256 这类 Merkle-Damgård 结构哈希上存在著名的**长度扩展攻击（Length Extension Attack）**。必须使用标准库提供的 **HMAC（RFC 2104）**。
- **V2（严格绑定原始字节 `Buffer` / `bytes`）**：在 HTTP 网关或 Webhook 路由中，先读取原始字节流做 HMAC 验证，验签通过后才允许调用 `JSON.parse()` / `json.loads()`。
- **V3（恒定时间比较 + 长度不泄漏）**：
  - Python 使用 `hmac.compare_digest(expected, provided)`；
  - Node.js 使用 `crypto.timingSafeEqual(bufA, bufB)`。**特别注意**：Node.js 的 `crypto.timingSafeEqual` 在两个 Buffer 长度不等时会直接**抛异常 `RangeError`**！因此必须先比较字节长度（或者对两者再做一次固定 32 字节的哈希后再比对，连长度本身都隐藏）。

### 3.1 Node.js 生产级 HMAC 原始字节验签函数

```javascript
import crypto from 'node:crypto'

/**
 * 生产级 Webhook HMAC-SHA256 验签器。
 * 1. 仅接受原始 Buffer 字节，拒绝重序列化 JSON；
 * 2. 支持 "sha256=<hex>" 与纯 "<hex>" 两种常见签名头；
 * 3. 先将期望与提供的摘要统一转换为 Buffer 并检查长度，再调用 timingSafeEqual。
 */
export function verifyWebhookSignature(secret, rawBodyBuffer, signatureHeader) {
  if (!Buffer.isBuffer(rawBodyBuffer)) {
    throw new TypeError('rawBodyBuffer 必须是未经解析的原始 Buffer')
  }
  if (typeof signatureHeader !== 'string') return false

  const normalized = signatureHeader.trim().toLowerCase()
  const hex = normalized.startsWith('sha256=') ? normalized.slice(7) : normalized
  if (!/^[0-9a-f]{64}$/.test(hex)) return false

  const expected = crypto.createHmac('sha256', secret).update(rawBodyBuffer).digest()
  const provided = Buffer.from(hex, 'hex')
  if (expected.length !== provided.length) return false

  return crypto.timingSafeEqual(expected, provided)
}

// 验证
const secret = 'whsec_demo_secret'
const raw = Buffer.from('{\n  "type": "push",\n  "id": 42\n}', 'utf8')
const header = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex')

console.log('原始字节验签:', verifyWebhookSignature(secret, raw, header))
console.log('篡改1字节验签:', verifyWebhookSignature(secret, Buffer.from(raw.toString().replace('42', '43')), header))
console.log('短签名安全拒绝:', verifyWebhookSignature(secret, raw, 'sha256=deadbeef'))
```

### 3.2 Python 版对应实现（已在仓库落地）

仓库 `llm-from-scratch/labs/m02_net/net_labs.py` 中的 `sha256_hex`、`compute_hmac_sha256_hex`、`verify_hmac_constant_time` 与上面 Node.js 实现严格对称：

```python
import hashlib
import hmac

def verify_hmac_constant_time(secret: bytes | str, raw_bytes: bytes, signature_hex: str) -> bool:
    key = secret.encode("utf-8") if isinstance(secret, str) else secret
    expected = hmac.new(key, raw_bytes, hashlib.sha256).hexdigest()
    provided = signature_hex.strip().lower()
    if provided.startswith("sha256="):
        provided = provided[len("sha256=") :]
    return hmac.compare_digest(expected, provided)
```

---

## 四、真实网络 / 延时观测实验

下面这段实验脚本直接用高精度单调时钟 `time.perf_counter_ns()`，对比“早期返回 `naive_eq`”与“恒定时间 `hmac.compare_digest`”在 **首字节不同** vs **末字节不同** 时的真实耗时差距，并同时验证 **SHA-256 雪崩效应**（仅翻转 1 个 bit，计算两个摘要间翻转了多少位）：

```bash
.venv/bin/python -c '
import hashlib, hmac, statistics, time

# 1) 实测 SHA-256 雪崩效应：仅翻转 1 个 bit
b1 = b"hello deepseek llm"
b2 = bytes([b1[0] ^ 1]) + b1[1:]  # 只改第 0 字节的最低 1 位
d1 = hashlib.sha256(b1).digest()
d2 = hashlib.sha256(b2).digest()
flipped_bits = sum((x ^ y).bit_count() for x, y in zip(d1, d2))
print(f"SHA-256 雪崩效应: 输入仅差 1 bit，输出 256 bit 中翻转了 {flipped_bits} bit ({flipped_bits/256:.1%})")

# 2) 实测早期返回 vs 恒定时间比对耗时差异
def naive_eq(a: bytes, b: bytes) -> bool:
    if len(a) != len(b):
        return False
    for x, y in zip(a, b):
        if x != y:
            return False
    return True

target = b"a" * 4096
miss_first = b"b" + b"a" * 4095
miss_last = b"a" * 4095 + b"b"

def bench(fn, a, b, rounds=2000):
    samples = []
    for _ in range(rounds):
        t0 = time.perf_counter_ns()
        fn(a, b)
        samples.append(time.perf_counter_ns() - t0)
    return statistics.median(samples)

n_first = bench(naive_eq, target, miss_first)
n_last = bench(naive_eq, target, miss_last)
c_first = bench(hmac.compare_digest, target, miss_first)
c_last = bench(hmac.compare_digest, target, miss_last)

print(f"naive_eq       中位耗时: 首字节错={n_first:.0f} ns, 末字节错={n_last:.0f} ns, 比值={n_last/max(n_first,1):.1f}x")
print(f"compare_digest 中位耗时: 首字节错={c_first:.0f} ns, 末字节错={c_last:.0f} ns, 比值={c_last/max(c_first,1):.2f}x")
'
```

在典型 Apple Silicon / x86 机器上，你会亲眼看到 `naive_eq` 的末字节错误耗时比首字节错误高出**数十倍**，而 `hmac.compare_digest` 的比值稳稳贴近 **`1.00x`**！

再跑一遍仓库里的密码学单元测试：

```bash
.venv/bin/pytest llm-from-scratch/tests/test_env_and_vol1.py -k test_sha256_and_hmac -v
```

---

## 五、动手实验与思考题

### 实验 1：亲手构造一次 CAS 内容寻址去重目录
写一个 20 行的小脚本：接受任意字节文件，计算 `digest = sha256_hex(raw)`，把它原子写入 `.cas/<digest[:2]>/<digest>`（复用 M01 的原子写策略！）。连续写入两个内容相同但文件名不同的文件，确认磁盘上只生成了 `1` 个 blob 文件；再手动篡改 blob 里的 1 个字母，验证重新读出时校验哈希能立刻报警。

### 实验 2：排查 `Express/FastAPI` Webhook 验签失败 Bug
同事接了一个 GitHub Webhook，发现线上 100% 返回 `401 Invalid Signature`。他在群里贴出的代码是：
```python
@app.post("/webhook")
async def webhook(payload: dict, request: Request):
    raw = json.dumps(payload).encode("utf-8")
    sig = request.headers.get("X-Hub-Signature-256", "")
    if hmac.new(SECRET, raw, hashlib.sha256).hexdigest() != sig:
        return {"ok": False}, 401
```
请找出这段代码里的 **全部 3 个安全/正确性 Bug**！（提示：① 不该用 `json.dumps(payload)`，必须 `await request.body()` 拿原始字节；② 未剥离 `sha256=` 前缀；③ 用 `!=` 而非 `hmac.compare_digest` 存在时序泄漏。）

### 实验 3：检查你本机的 Python CA 证书路径
运行 `.venv/bin/python -c "import ssl; print(ssl.get_default_verify_paths())"`，看看当前虚拟环境的 `cafile` 和 `capath` 指向哪里，理解为什么以后遇到企业内网代理或老版 macOS Python 时应该检查这里而不是写 `verify=False`。

### 思考题
1. 为什么在 HMAC 验签之外，工业级 Webhook（如 Stripe、Slack）还要求在签名原文里拼入一个**时间戳字段 `t`** 并拒绝超过 5 分钟的请求？（提示：关键词 **重放攻击 Replay Attack**。）
2. 为什么绝不能把密码直接做一次 `SHA-256(password)` 存在数据库里？密码存储应该用什么算法（加盐 + 慢哈希如 Argon2id / scrypt / bcrypt）？

---

## 六、大厂高频面试追问 & 前沿拓展

::: details 进阶深潜：大厂底层原理与面试追问（初学可先跳过）

### 6.1 高频面试连环问

1. **面试官：为什么 TLS 握手阶段用非对称加密，传数据阶段要切换成对称加密？**
   - 答：非对称加密解决“**双方事先没见过面也能安全协商秘密 + CA 验证身份**”的问题，但计算开销极大；对称 AEAD 加密（AES-GCM / ChaCha20-Poly1305）利用硬件指令集吞吐极高，既保密又自带完整性认证标签（防密文篡改）。两者结合实现“1-RTT 安全建连 + 万兆级流式加密吞吐”。
2. **面试官：有了 `SHA-256(secret + message)` 为什么还需要 HMAC？**
   - 答：SHA-256 基于 Merkle-Damgård 构造，攻击者在不知道 `secret` 但知道 `len(secret)` 和 `SHA-256(secret + message)` 的前提下，可以合法地计算出 `SHA-256(secret + message + padding + evil_suffix)`，这就是**长度扩展攻击**。HMAC 通过内外两层嵌套哈希 $H((K \oplus \text{opad}) \| H((K \oplus \text{ipad}) \| m))$ 彻底阻断了该攻击。
3. **面试官：Node.js 里 `crypto.timingSafeEqual(a, b)` 有什么坑？**
   - 答：当 `a.length !== b.length` 时它会直接抛 `RangeError`；且如果直接比对用户输入的明文长度，会暴露长度信息。工程上应先校验十六进制格式（固定 64 字符 → 32 字节），或对两边先做同长度 HMAC/SHA-256 摘要后再 `timingSafeEqual`。

### 6.2 与 `my-dsh` 及大模型推理服务的前沿衔接

在本书后续的 `my-dsh` 全栈工程和 LLM 训练基础设施中，今天的三个原语会反复出现在核心路径里：

- **自动化 Webhook 触发器（卷六）**：当 GitHub / GitLab 推送 PR 或 CI 失败事件到 `my-dsh` 的 Webhook 服务时，第一道守门员正是本节的 **原始 `Buffer` HMAC-SHA256 + `timingSafeEqual` + 时间戳防重放**。
- **CAS 附件去重与模型权重校验（卷二～卷六）**：无论是 Agent 读取截图/文档存入会话目录，还是下载动辄数 GB 的开源模型权重（Safetensors / GGUF），都使用 **SHA-256 内容寻址**确保“不重复存储 + 零静默位翻转”。
- **HTTPS/TLS 零妥协原则**：所有向 DeepSeek / OpenAI 等云端 API 发送凭证与代码的客户端，必须强制开启完整 CA 证书链校验与 TLS 1.3，严禁关闭证书校验。

:::
