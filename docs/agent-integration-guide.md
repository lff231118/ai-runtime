# AI Runtime — Agent 调用使用文档（外部集成指南）

> 适用对象：需要把 AI Runtime 当作"模型执行节点"来调用的外部 Agent（如 Hermes/翠花、OpenClaw）。
> 适用版本：AI Runtime v2（`dist/cli/index.ts` + `RuntimeHttpServer`）。覆盖能力：HTTP `/run` 调用、`/control/start` 自启浏览器、**模型/模式钉选（modelPin，2026-09-02 起）**。最后核对：2026-09-04。

## 0. 一句话结论

**可以调用。** 只要本机运行着 `AI Runtime.exe`，它就会在本地 `127.0.0.1:8787` 自动起一个 HTTP 服务。Agent（Windows 上的 Hermes、或 WSL 里的 OpenClaw）向这个服务发 HTTP 请求（或跑一条 CLI 命令），就能把 `chatgpt / claude / gemini / deepseek / qwen / qianwen / yuanbao` 当作统一的可调用节点来用——**不需要 Agent 自己持有这些模型的 API key**。

设计定位：AI Runtime 是 **Browser Runtime（传输层）**，不是智能层。它把浏览器里的 AI Web 变成可被统一调用的执行节点；模型本身的智能来自各家 Web 产品。

## 1. 架构（调用前必读）

```
[ 你的 Agent ]
     │  HTTP  POST /api/providers/{provider}/run
     ▼
[ AI Runtime.exe (GUI) ]  ──spawn──▶  [ Core 常驻进程 ]
     │                                      │  node dist/cli/index.js serve --port 8787
     │                                      ▼
     │                            RuntimeHttpServer @ 127.0.0.1:8787
     │                                      │
     │                                      ▼
     │                            Chromium（headed，常驻复用）
     │
     └──── Agent 也可直接跑 `airuntime run` 命令（复用同一 Core 或冷启动）────┘
```

> **韧性（2026-08-25 修复）**：Core 进程已加全局异常兜底 + GUI 自愈——单个 provider 调用出错（包括会话失效导致 page 关闭）**不会再拖垮整个 8787 服务**；Core 若异常退出，GUI 会在 ~1.5s 后自动重启它。因此「exe 在跑 ≈ 服务在跑」现在成立。

- `AI Runtime.exe` 启动 → 自动 spawn 一个 Core 子进程，监听 **`127.0.0.1:8787`**（仅本机回环，不暴露到公网）。
- 这个 8787 服务就是 Agent 的调用入口。**exe 在跑 = 服务在跑。**

## 2. 前置条件（由人类做一次，Agent 不能代劳）

1. **`AI Runtime.exe` 正在运行。**
2. **浏览器已启动**：exe 启动后**不会**自动开浏览器，需要点 GUI 里的「启动」按钮，或让 Agent 发一次 `POST /api/control/start`（见 §4）。否则 `/run` 会报 `Browser not launched`。
3. **每个 provider 至少人工登录过一次**（登录态存到 `data/sessions/{provider}.json`）。登录涉及验证码 / 人机校验，**Agent 无法自动完成**，必须由人类在浏览器里登完。此后 session 会自动续期（每次 `/run` 后核心会 `save` 落盘最新态）。

> 未完成第 3 步就调 `/run`，核心会进入"首次登录流程"并等待人工操作，最终超时失败。所以**调用前先确认目标 provider 已登录**。

## 3. 方式 A：HTTP API（★ 推荐，语言无关）

Agent 只需能发 HTTP 请求即可，**不需要 Node.js**。

### 3.1 健康检查（建议每次调用前先探）

```
GET http://127.0.0.1:8787/api/health
→ { "ok": true, "version": "1.0.0", "browserRunning": true }
```

先用这个确认服务在线、且 `browserRunning:true`（若为 `false` 就先发 `control/start`）。

### 3.2 核心调用：执行一次 Prompt

```
POST http://127.0.0.1:8787/api/providers/{provider}/run
Content-Type: application/json

{ "prompt": "用一句话解释什么是量子纠缠" }
```

响应：

```json
{ "ok": true, "markdown": "量子纠缠是指……（模型返回的 Markdown 正文）", "truncated": false }
```

- `{provider}` ∈ `chatgpt` / `claude` / `gemini` / `deepseek` / `qwen` / `qianwen` / `yuanbao`
- 请求体可选字段：`loginTimeoutMs`（默认 600000，即 10 分钟）、`debug: true`（排错时打印页面信息）
- **`truncated` 字段（2026-08-26 新增）**：`true` 表示本次返回的结果**可能不完整**（如触发网络捕获 180s 硬上限被迫截断兜底）。⚠️ **语义分叉（重要）**：`truncated:true` 当前**无法精确区分具体原因**——它既可能对应「硬上限超时兜底截断」，也可能对应「网络中断 / 解析失败导致的不完整」。调用方应**统一视为「结果可能不完整，需谨慎 / 重试」**，**不要**隐含「`true` 就等于超时」的简化假设。正常完整收尾时 `truncated:false`。对应实现见 `src/providers/base.ts` 的 `CaptureAnswerResult.truncated` 注释。

#### 示例（curl）

> ⚠️ **Windows 中文 payload 红线（必读）**：Windows 的 git-bash / CMD / PowerShell 终端默认编码为 **GBK (CP936)**。如果直接在 `-d` 参数里**内联中文**（如 `curl ... -d '{"prompt":"你好"}'`），终端会把中文字节按 GBK 编码原封不动传给 curl → 服务端收到的是 **被 GBK 污染的字节**（不是合法 UTF-8）→ 模型收到乱码（典型症状：◆◆◆◆◆ 钻石问号 / Moji-bake）。
>
> **规则：中文 prompt 一律走文件投递，禁内联。** 下面的示例演示正确姿势。

**正确姿势（文件投递，跨平台安全）：**

```bash
# 1. 创建请求体文件（UTF-8 无 BOM）
echo '{"prompt":"用一句话解释什么是量子纠缠"}' > body.json

# 2. 用 --data-binary @文件名 投递（curl 从文件读字节，绕过终端编码）
curl -s -X POST http://127.0.0.1:8787/api/providers/deepseek/run \
  -H "Content-Type: application/json" \
  --data-binary @body.json
```

> **为什么用 `--data-binary` 而非 `-d`？** `-d` / `--data`（及 `--data-ascii`）默认把 `Content-Type` 设为 `application/x-www-form-urlencoded`，且会对数据做**换行归一（CRLF→LF）**——若请求体文件含 CRLF 会被改写，存在破坏 JSON 结构的风险；`--data-binary` 则**字节级原样发送、不做任何转换**，配合显式 `-H "Content-Type: application/json"` 保证 UTF-8 JSON 完整到达。（真正会做 percent-encode、`{`→`%7B` 的是 `--data-urlencode`，本指南不使用。）
>
> **纯英文 prompt 不受影响**（ASCII 在 GBK/UTF-8 中编码一致）。只有包含中文 / 日文 / 非拉丁文字时才必须走文件投递。

#### 示例（Python）

```python
import requests
r = requests.post(
    "http://127.0.0.1:8787/api/providers/deepseek/run",
    json={"prompt": "用一句话解释什么是量子纠缠"},
    timeout=600,
)
print(r.json()["markdown"])
```

#### 示例（Node.js / OpenClaw）

```js
const res = await fetch("http://127.0.0.1:8787/api/providers/deepseek/run", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ prompt: "用一句话解释什么是量子纠缠" }),
});
const { markdown } = await res.json();
console.log(markdown);
```

> 服务已设 `Access-Control-Allow-Origin: *`，即使是浏览器内运行的 Agent 也能跨域调用。

## 4. 方式 B：CLI 命令 `airuntime run`

项目自带 CLI（`src/cli/index.ts`）。**注意：当前打包产物里只有 `AI Runtime.exe`（GUI），CLI 是随包的一段 Node 脚本 `dist/cli/index.js`，没有独立的 `airuntime.exe` 可执行文件。** Agent 要"用 CLI"需这样调：

```bash
# 注意：CLI 当前没有「文件投递」类参数（如 --prompt-file）。含中文的 prompt 在 Windows 下
# 会被 GBK 终端编码污染，故 CLI 仅适合纯英文 prompt；中文请走 §3 的 HTTP API 文件投递。
node "<AI Runtime 安装目录>/resources/app/dist/cli/index.js" run \
  --provider deepseek \
  --prompt "explain quantum entanglement in one sentence"
```

> ⚠️ **CLI 同样受终端编码影响**：Windows 下 `--prompt "中文内容"` 会被 GBK 终端污染。当前 CLI 无文件投递参数，含中文时请走 **HTTP API（§3）的 `--data-binary @body.json` 文件投递**，不要试图用 CLI 传中文。

- 它会**优先连本机 8787 的常驻服务**（命中则复用已开的浏览器，零冷启动）；连不上才降级为本地冷启动（自己开浏览器，较慢）。
- `--headed`：仅冷启动路径生效，让浏览器可见。
- 输出：在 `===== MARKDOWN =====` 分隔符之间打印模型回复。

> 若希望 Agent 能更干净地"只敲 `airuntime run`"，可后续加一个薄的 `.cmd` / `.exe` 包装把 `node dist/cli/index.js` 与路径固化。这是个小增强，当前不影响通过 HTTP 调用（见 §3）。

## 5. 端点速查表

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查（含 `browserRunning`） |
| GET | `/api/providers` | 列出已注册 provider 及其在线状态 |
| POST | `/api/control/start` | **启动浏览器**（body 可带 `{"offscreen": true}` 让窗口在屏幕外运行） |
| POST | `/api/control/stop` | 关闭浏览器 |
| POST | `/api/providers/{name}/run` | **执行 prompt**：成功返回 `{ok:true, markdown, truncated}`（见 §7 `truncated` 语义）；失败返回 `{ok:false, code, message}`（见 §8） |
| POST | `/api/providers/{name}/login` | 打开浏览器让你登录（一般人工触发，Agent 不用） |
| POST | `/api/providers/{name}/login/confirm` | 「我已登完·保存」 |
| GET | `/api/stream/status` | SSE：实时状态流 |
| GET | `/api/stream/logs` | SSE：Core 日志流 |
| GET / PUT | `/api/settings` | 读取 / 修改设置（代理、captureMode、debug、**modelPin 钉选，见 §10**） |

## 6. 推荐的最小 Agent 工作流

```
1. GET  /api/health                 → 确认 ok 且 browserRunning:true
2. 若 browserRunning:false          → POST /api/control/start   （只需一次，浏览器常驻）
3. POST /api/providers/{provider}/run  {prompt}  → 取回 markdown
4. 若报 Browser not launched        → 回到第 2 步
```

浏览器启动一次后会常驻复用，后续 `/run` 都很快（不再重复开浏览器）。

## 7. 注意事项 / 排错

- **`gemini` 不稳定**：Google 风控可能触发 429，不建议作为主力节点（见项目 `docs/decisions-log.md` §1）。其余 6 个 provider（均为 primary）稳定可用。
- **WSL / OpenClaw 网络**：WSL2 的 `127.0.0.1` 默认与 Windows 主机网络隔离，直接访问 `127.0.0.1:8787` 可能连不上。解决：用 Windows 主机 IP（WSL 内通常取 `cat /etc/resolv.conf` 的 nameserver 地址）代替 `127.0.0.1`；或确认 Win11 的 WSL `localhostForwarding` 已开启。Windows 本机的 Hermes 直接用 `127.0.0.1` 即可。
- **首次 / 冷启动较慢**：浏览器从零开 + 页面加载 + 模型思考，单次可能 30s~数分钟；常驻复用后通常快很多。调用方 `timeout` 设大一些（≥ 600s）。
- **服务端 `/run` 等待硬上限 180s（primary provider）**：chatgpt/claude/deepseek/qwen/qianwen/yuanbao 走信号 C（网络权威），`waitForResponse` 整体硬上限 **180s**（`WAIT_RESPONSE_HARD_CAP_MS`）。当某 provider 的 DOM 容器选择器失效时，网络通道会兜底补全慢速回复——**qwen 实测 ~98.5s 属合法耗时，不是卡死**。所以调用方客户端超时**绝不能设 90s**（那是 shadow/gemini 的旧约定），须 ≥180s（本指南示例用 600s，已留足余量）。shadow provider（gemini）仍走信号 B，最长 90s。
- **`/run` 响应 `truncated` 字段（2026-08-26 新增）**：`true` 表示返回内容**可能不完整**。⚠️ **语义分叉（调用方务必注意）**：`truncated:true` **无法从一个布尔精确区分根因**——既可能来自「网络捕获 180s 硬上限被迫截断兜底」（见上条硬上限），也可能来自「网络中断 / 解析失败」。因此调用方应把它统一理解为「结果可能不完整，需谨慎处理或重试」，**不要**写死「`truncated:true` = 超时」的逻辑分支；正常完整收尾恒为 `truncated:false`。详细注释见 `src/providers/base.ts` 的 `CaptureAnswerResult.truncated`。

  - ⚠️ **shadow provider（当前仅 gemini）例外——`truncated` 恒为 `false`**：gemini 走 shadow 模式，对外 `text` **恒取自 DOM（selText，权威）**，其完整性不受网络捕获超时影响；网络捕获在 shadow 下仅用于记相似度（Step 3 对照），其 15s 软超时（`SHADOW_NET_TIMEOUT_MS`）触发**不代表**用户拿到的内容被截断。故 `captureAnswer` 在 shadow 分支把 `truncated` 固定写死为 `false`，**绝不**沿用 `net.result?.complete === false`——否则会系统性地把 gemini 正常长回复误报为 `truncated:true`（假阳性）。**该字段仅对 primary provider（chatgpt/claude/deepseek/qwen/qianwen/yuanbao）有意义。** 翠花对照组若覆盖 gemini，应断言其 `truncated` 始终 `false`，而非 `true`。
- **可见窗口（行为变更，2026-08-26）**：浏览器是 headed（可见）的。自本版起 `control/start` **默认静默**（`offscreen` 默认 `true`）——后台 Agent 调用开箱即无窗口弹出。若调试需看浏览器，显式传 `{"offscreen": false}` 才显示。这是一次**行为变更**（旧版默认可见），外部消费者需注意：沿用旧空 body 调用现在会得到静默行为。
- **排错日志**：Core 输出落在 `core-stdio.log`。**注意路径**：开发运行时是仓库根 `data/debug/core-stdio.log`；用打包后的 `AI Runtime.exe` 跑时，实际在 `release/win-unpacked/resources/app/data/debug/core-stdio.log`（即 `resources/app/` 之下，文档之前少写了一层 `resources/app`）。GUI 事件在同级 `gui-events.log`；在线探测诊断（hydration 耗时 / 各候选可见性 / online·offline 判定）无条件落在同目录 `session-watch.log`（2026-08-31 新增，排查「已过期」假阳性时优先看，详见 decisions-log §17）。调用异常时先看这三个文件。
- **Windows curl / CLI 中文编码炸裂（2026-08-30 翠花实测确认）**：在 Windows git-bash / CMD / PowerShell 中用 curl `-d` 内联中文 prompt（如 `curl ... -d '{"prompt":"你好"}'`），终端 GBK 编码会污染 UTF-8 payload → 服务端收到乱码 → 模型输出 ◆◆◆◆◆ 钻石问号（Moji-bake）。**根因是终端编码不是 UTF-8，不是 AI Runtime 的 bug。** 解决方案：**中文 prompt 一律走文件投递**（`--data-binary @body.json`，body.json 为 UTF-8 无 BOM），见 §3.2 curl 示例。Python / Node.js SDK 不受影响（进程内正确处理 UTF-8）。诊断特征：模型回复开头出现「你发的消息我无法识别」/ 乱码重复 / ◆◆ 字符。

## 8. 错误处理速查

| 现象 | 含义 / 解决 |
|---|---|
| `ECONNREFUSED` / 连不上 | `AI Runtime.exe` 没在跑，或 WSL 网络隔离 → 启动 exe / 改用 Windows 主机 IP。Core 若刚崩，GUI 会在 ~1.5s 自动拉起，稍等再试 |
| `502` / 空响应 | 连接或代理层错误（core 进程不在 / 请求经代理转发失败）。先确认 exe 在跑并重启 exe；现在 `/run` 已改为返回结构化错误而非崩进程，正常失败不会再出 502 |
| `/run` 返回 `{ok:false, code:"BROWSER_NOT_STARTED"}` | 浏览器没启动 → 先 `POST /api/control/start` |
| `/run` 返回 `{ok:false, code:"SESSION_INVALID"}` | 该 provider 登录态失效（页面跳登录页）→ **人工重新登录一次**；本调用会把该 provider 在 `/api/providers` 里的状态翻成 `expired`，不再虚假报 `online` |
| `/run` 返回 `{ok:false, code:"RUN_FAILED"}` | 其它运行期错误，看 `message` 字段定位 |
| `/api/providers` 里某 provider = `expired` | 登录态过期（≠ 没登录过）。先人工重登，再调用 |
| `/api/providers` 里某 provider 报 `expired` 但 `/run` 实际能调通 | 可能是「已过期」**假阳性**（探测未等水合 / `hasVisibleLoginButton` 误判，见 decisions-log §17）——先查 `data/debug/session-watch.log` 的 `result` / `stillOnLogin` 字段，必要时重登确认 |
| `/api/providers` 里某 provider 报 `online` 但调用失败 | `online` 是「尽力而为」：基于 session 文件存在 + 在线探测，探测窗口内可能乐观误报。调用方**务必处理 `/run` 的 `ok:false`**，不要盲信 `online` |
| `/run` 走完但超时 / 停在登录 | 该 provider 未登录 → 人工登一次 |
| `404 not found` | 路径 / 方法拼错，对照 §5 |
| `/run` 返回 `ok:true` 但回复为空 / 明显不是你要的内容 | **检查请求体字段名是不是写成了 `message`（错误）而非 `prompt`（正确）**。服务端只认 `body.prompt`（`RuntimeHttpServer.ts` 的 `run` handler），用 `message` 会使 `prompt` 为空被发出。先查本指南 §11 或源码确认字段名，绝不猜 |
| gemini 报 429 | Google 风控，换其他 provider 或将其改回 shadow 模式 |

> `/run` 的错误统一结构：`{ "ok": false, "code": "BROWSER_NOT_STARTED" | "SESSION_INVALID" | "RUN_FAILED", "message": "<可读错误>", "provider": "<name>" }`。调用方用 `ok` 字段判断是否成功，用 `code` 区分失败类型。

> ⚠️ **已知局限（启发式，非结构化判定）**：`SESSION 校验` 是靠**错误文案正则**（`/Target page|context or browser has been closed|已关闭|login|登录/i`）命中分类的，不是靠错误类型 / 错误码本身。当前已知的「页面跳登录页 → target page 关闭」场景能命中；但若 Playwright 未来改了报错措辞、或出现另一种 session 失效但文案不同的错误，正则会静默匹配不上、退化成笼统的 `RUN_FAILED`，「假在线」问题可能在那种场景下悄悄复发。排查「assumed online 但实际不可用」时，第一时间想到这里（对应源码 `RuntimeHttpServer.ts` 的 `\run` handler）。

## 9. 占位符防御：在调用侧要求「纯文字回复」（第一层）

千问（qianwen，primary）与元宝（yuanbao，primary）在回复里可能透出 **文档 / 视频 / 图片卡片占位符**，会裸奔进网络捕获文本、污染纯文字对比。代码（`src/network/protocols.ts` 的 `stripArtifactReferenceTokens`）当前统一识别 **4 类**：

- 千问：`[(doc_common_card_N)]`（Word / PDF 文档卡片引用，非图片）
- 千问：`[(video_note_list_N)]`（视频笔记卡片引用）
- 元宝：`[](@replace=N)`（结尾引用占位符）
- 元宝：`[](@mark_underline=N)`（引用标注占位符）

四类占位符**不含正文内容**——一旦发生会让双轨相似度丢分（此前真机双轨已实测）。

**两层防御（缺一不可）**：

1. **第一层（调用侧，本指南职责）**：向 `{prompt}` 追加一句「请用纯文字回复，不要生成文档 / 图片 / 卡片附件」。能从源头避免 provider 产生卡片——最高信号、最干净的方案。
2. **第二层（代码兜底）**：`stripArtifactReferenceTokens` 作为 `QIANWEN_PROTOCOL` / `YUANBAO_PROTOCOL` 的 `postProcess`，对上面 4 类占位符统一剔除（仅删 token，相邻正文不损）。剥离模式经**注册表**管理：`ARTIFACT_PATTERNS` 初始含「千问文档卡片」+「元宝 `@replace`」两类，运行时经 `registerArtifactPattern()` 再追加「千问视频卡片 `video_note_list`」+「元宝 `@mark_underline`」两类（注册时强制 `g` 标志 fail-fast）。新增 provider 的占位符只需调 `registerArtifactPattern()` 登记，无需改核心逻辑；翠花 2026-08-30 实测后已追加后两类。

> 经验：属「绕过坑」而非代码缺陷 —— 用户 / 上游 Agent 使用时主动要求纯文字即可，无需为 churn。两层都到位后，这类占位符不会再影响验收。

## 10. 模型 / 模式钉选（modelPin）

> 能力上线：2026-09-02（元宝两级联动钉选 `d61207f` → 千问 override `9297ae6` → 统一 GUI 下拉 `c330fba`）。**允许外部 Agent 在调用前就锁定某 provider 的「模式 / 模型」，避免每次手动选 / 避免 provider 偏好残留导致慢速模式。**

### 10.1 是什么

`modelPin` 是一份**持久化配置**：为某个 provider 指定「下次 `/run` 时自动套用的模式 + 可选模型」。Core 在每次 `/run` 发 prompt **之前**，读取该配置并尝试把页面切到目标模式/模型（若当前已是目标则跳过，不抢占）。

- 适用场景：元宝默认被 provider 偏好持久化成「专家模式」→ 回复慢、易超时；钉成「快速回答」即可规避。千问出厂即钉「快速」避免继承慢速模式。
- **不抢占、不立即切**：设置后立即生效，但只在下一次 `/run` 时套用（不会在 GUI 空闲时乱点页面）。设置后**无需重启 Core**。

### 10.2 怎么设（HTTP API）

`PUT /api/settings`，body 里带 `modelPin` 字段：

```json
{
  "modelPin": {
    "yuanbao": { "optionText": "深度思考", "model": "Hy3" },
    "qianwen": { "optionText": "快速" }
  }
}
```

- `optionText`：**模式名，必须逐字匹配该 provider 页面 DOM 里的真实标签**（见 10.3）。不匹配会静默降级——保持当前模式、不报错、不切换。
- `model`：**可选**。省略则只钉模式、不钉模型（模型走页面默认 / provider 内置默认）。
- **清除（还原出厂默认不钉）**：把该 provider 设为 `null`：

```json
{ "modelPin": { "yuanbao": null } }
```

- 热生效：`PUT` 成功后配置立即写盘并载入内存，**下一次 `/run` 即套用**，无需 `control/stop` / `restart`。

### 10.3 各 provider 合法 `optionText` 值（2026-09-04 核实）

> ⚠️ **这些值是页面 DOM 真实标签，provider 改版会变。以你本机实际页面为准；下方为当前核实值。**

| provider | 模式 `optionText`（合法值） | 模型（可选，`model` 字段） |
|---|---|---|
| `yuanbao` 元宝 | `快速回答` / `深度思考` / `专家模式` | `Hy3` / `DeepSeek` / `Hy4 preview` |
| `qianwen` 千问 | `快速` / `思考研究`（**无「深度思考」、也无「专家模式」**） | `Qwen3.7-千问` / `Qwen3.8-Max` / `Qwen3.7-Max` / `Qwen3.6-Flash` |
| `chatgpt` / `claude` / `gemini` / `deepseek` / `qwen` | 以各 provider 当前页面 DOM 标签为准（本指南未逐一核实，调用前请先在 GUI 下拉或页面查看真实文本） | 同上，以页面为准 |

> ⚠️ **千问模式名坑（2026-09-04 实证，务必注意）**：千问的真实模式是 **`快速`** 和 **`思考研究`**，**没有「深度思考」、也没有「专家模式」**。铁证见 `data/debug/model-pin.log`：钉「深度思考」3 次全部 `千问.模式选项「深度思考」count=0` → 未命中降级；而「思考研究」`count=1` 且切换成功 2 次。写成 `深度思考` 会**静默不生效**（`ok:true` 但模式没切），与本指南 §11 的「先查确认字段名」是同类坑。

> ⚠️ **元宝模型钉选的实际限制（2026-09-04 实证）**：元宝的「模型切换器」面板**只显示当前模型，不列出其它模型**。日志显示：当前为 `Hy3` 时，步3 的「命中」其实是「当前模型已经是 Hy3」（非真正切换）；当前为 `Hy4 preview` 时，面板里根本没有 `Hy3` 可点 → 必降级。因此**元宝目前只能可靠地钉「模式」（快速回答/深度思考/专家模式），跨模型切换（如 Hy4 preview → Hy3）实际做不到**。若要切换模型，需在页面上人工先切一次，让当前模型变成目标模型。

> GUI 里「元宝 / 千问」两家的模式、模型已做成下拉（含「不钉 / 出厂默认」哨兵项），选完即 `PUT /api/settings` 持久化；外部 Agent 直接 `PUT` 等价于在 GUI 选。

### 10.4 怎么验证生效（可选，排错用）

1. 启动 Core 时设 `AIRUNTIME_DEBUG=1`（仅 debug 模式 `modelPin` 才落盘诊断）：
   ```
   set AIRUNTIME_DEBUG=1
   node_modules\.bin\tsx.cmd src\cli\index.ts serve
   ```
2. 调一次 `/run` 后，查 `data/debug/model-pin.log`：
   - 成功切换：`切换结果=成功 当前=<optionText>`
   - 已在该模式（无操作）：`当前已是「<optionText>」→ 跳过(无操作, 不触发切换)`
   - 未命中（降级）：`切换结果=降级(前向兼容)...` / `未命中模式选项=... → 降级` —— 多半是 `optionText` 拼写 / 标签不匹配，回去核对 10.3。

### 10.5 常见坑

- **`optionText` 不逐字匹配 = 静默无效果**：Core 找不到匹配标签时**不报错、保持当前**，调用方只会发现「没切过去」。务必用 10.3 的精确字符串。
- **`model` 拼错同理静默降级**：模型名未定位时只钉模式、模型保持当前，不抛错。
- **不要和 `prompt` 混在同一个 `/run` body 里**：`modelPin` 走 `/api/settings`（独立 `PUT`），`prompt` 走 `/api/providers/{name}/run`。两者是不同端点、不同请求。

## 11. 调用红线：先查字段名，绝不猜

> 2026-09-04 翠花实测踩坑：向 `/run` 发了 **`message`** 字段，而源码实际只认 **`prompt`** → 服务端 `body.prompt` 为空 → 发出空 prompt / 调用异常。根因是「凭记忆猜字段名」，没查本指南或源码。

**三条铁律（调用方务必遵守）：**

1. **发请求前先查本指南或源码确认字段名，绝不凭记忆猜。** `/run` 的请求体字段是 **`prompt`**（不是 `message`、不是 `text`、不是 `query`）。源码锚点：`src/server/RuntimeHttpServer.ts` 的 `run` handler 读 `body.prompt`。
2. **中文 prompt 一律走文件投递**（见 §3.2），不内联到命令行 `-d` / `--data`（GBK 终端污染 UTF-8 → 模型收到乱码）。
3. **务必处理 `/run` 的 `{ok:false}` 响应**（见 §8），不要盲信 `/api/providers` 的 `online` 乐观状态。

> 排错口诀：**字段名对不对？中文走没走文件？`ok` 看了没？** 三问能挡掉 90% 的"服务调不通"假象。
