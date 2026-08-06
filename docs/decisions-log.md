# AI Runtime v2.0 — 决策日志（Decisions Log）

> 记录关键架构/修复决策、被推翻的假设、已知局限。按模块/时间整理，便于日后排查时直接翻对应条目。
> 架构细节（ProtocolConfig、Signal C 机制、5 个 provider 的 protocol 差异）见 `网络层监听方案改动提案-修订v2.md`，本文不重复——只记"为什么这么选"和"曾经错在哪"。

---

## 1. Provider capture mode（primary / shadow）

| Provider | 当前模式 | 说明 |
|---|---|---|
| deepseek / qwen / chatgpt | `primary` | Phase 1 起即 primary |
| claude | `primary` | shadow → **2026-08-05 翻 primary**（三方认可：Claude / 翠花 / 用户） |
| gemini | `shadow`（明确跳过） | Google 网络风控不确定性，不阻塞项目进程 |

- **决策原则**：`captureMode` 显式写在各 provider 的 `CONFIG` 里；不设则回落全局默认 `shadow`（`BaseWebChatAdapter.ts`）。
- **gemini 跳过的理由**：历史撞过 429 / `ERR_CONNECTION_CLOSED`，属出口 IP 信誉问题、非代码缺陷。为其卡住整个项目进程不划算，待风控稳定再评估。

---

## 2. claude CP1252 双重编码 → `decodeBodyBuffer` 修复

- **根因**：claude 的 `text/event-stream` 缺/错 charset → CDP 在 materialize `response.body()` 时把干净 UTF-8 字节按 Latin-1/CP1252 读一遍再 UTF-8 重编码（双重编码）。
- **修复**：`src/network/encoding.ts` 的 `decodeBodyBuffer`（**B 类模式匹配式反向还原**）——检测到双重编码特征时按 CP1252 还原原始字节再 UTF-8 解读；对干净输入是恒等变换、零副作用。`ResponseListener` 唯一解码点接入。
- **验证**：4 个全新提示词 primary 复测（2 短 2 长，长回复跨多 SSE chunk）`netText` 全净，零 `â€` 类 mojibake。
- **⚠️ 已知局限（留痕）**：修复机制是启发式，非确定性解码。安全阀门 = "含 CJK 才采纳还原"。→ 纯非 CJK 场景（日语假名 / 韩语 / 带重音欧语）若触发 CDP charset 误判，会静默放过一次乱码。claude 当前主要中文对话，发生概率低；但**下次遇非中文乱码回复，应首先想到这里**，而不是从头排查。

---

## 3. 被推翻的假设（排查时踩过的坑，留痕防再犯）

### 3.1 "4012 = 存储层截断"
- **原假设**：claude `netTextLen` 多次出现 4012，与某 store 长度一致 → 存储截断。
- **真相**：4012 是 debug 脚本 `test-dual-track.ts:259` 的 `cap()`（4000 + `…[truncated]`）产物，**非生产问题**。生产 `netText` 未截断（同次 `netTextLen` 6745 / 6077）。
- **教训**：表面数字巧合不等于因果。评审/排查建议先核对实际数据/代码，不盲从。

### 3.2 "代理污染（AIRUNTIME_PROXY）导致乱码"
- **原假设**：代理 `http://127.0.0.1:7897` 损害了响应字节，去掉代理重跑即可验证。
- **真相**：跨 provider（deepseek / qwen / chatgpt）同代理、同 CDP 路径、`netText` 全干净 → 代理若损应无差别污染，证伪。乱码是 claude 专属、发生在 `response.body()` 上游（CDP charset 怪癖）。
- **教训**：跨对照组证据能快速证伪"全局污染"类假说。代理在大陆是必需通道，去掉是死路。

---

## 4. chatgpt 已知局限（同类留痕）

- **机器键守卫白名单**：靠键名白名单判断，换键名静默失效（已知、非阻塞）。
- **`similarity` 偏低是度量口径问题**：`selText` 含自发配图 + chrome 噪声，非 `netText` 质量。

---

## 5. P5 GUI 进程模型决策（2026-08-05 讨论）

- **Core 独立 Node 进程**，GUI 与 CLI 是对等客户端（**不寄宿 Electron**）。
- **传输**：`localhost HTTP + SSE`。Core 暴露 REST + 日志/状态流；GUI / CLI 都是 HTTP 客户端，curl 可调试。Electron 原生 `ipcMain` 不适用（Core 非 Electron 内部模块）。
- **拉起方式：(c) 混合**——
  - GUI 启动 spawn Core 为子进程（默认路径，最简单）；
  - 同时留 `airuntime serve` 独立常驻口子；
  - CLI 优先连常驻、连不上降级冷启动（= 当前行为，零风险）。
- **暂不做 (b) 跨平台常驻服务**（Windows 服务 / macOS launchd / Linux systemd）——隐性成本被低估，且"GUI 关后 CLI 仍能连常驻"需求**未经验证**。等真需要再升级。
- **`login()` 自开 `BrowserManager` 的不一致**：常驻模型下改为复用常驻 `this.browser` 开 headed context，顺手并掉（低风险、改动清楚）。
- **Core 常驻服务 API 表面（契约草案）**：REST（`/api/health`、`/api/providers`、`/api/providers/:name/login`、`/api/control/start|stop`、`/api/settings` GET/PUT）+ SSE（`/api/stream/status` 在线状态变化、`/api/stream/logs` 日志流）。GUI 消费除 run 外全部接口。
- **`/api/providers/:name/run` 调用方只有 CLI，不是 GUI**（对齐 plan §2.1「GUI 管理 / CLI 调用」+ §2.3「不做手动调用入口」）。该接口意义 = 让 CLI 从"本地 new Core 冷启动"改为"HTTP 打常驻 Core"，达成避免每次冷启动的目标；底层复用同一 `RuntimeCore.run()`，CLI 保留连不上 Core 时降级冷启动（同一方法，无重复实现）。
- **`run` 不做 job-id / progress SSE / cancel**（回应"要不要加 execution 进度/取消"）：GUI 不触发 run → 需求方只剩 CLI，而 CLI 当前就是阻塞等结果（同今日行为），无人提出"取消正在跑的 execution"需求。为未验证的 GUI 式进度条+取消按钮先建基础设施 = 与 (b) 同类坑，不做。
- **鉴权**：绑定 `127.0.0.1`、单机单用户，**暂不鉴权**；风险提示——本机其他进程理论上可打到接口（含 `/run`、`/login`），未来若支持远程访问须重新评估。

**为什么是 (c) 而非 (b)**：plan 文档写了"常驻服务"，但该能力是否真被需要尚未验证（当前实际用法是经 work buddy / 翠花操作，不是终端用户天天开关 GUI、指望 CLI 在 GUI 关闭后秒连常驻）。为未验证场景直接上最重实现，与"先查 chatgpt patch 结构、后来发现该走场景限定"是同类教训。

---

## 6. 贯穿的方法论纪律

- **先读代码 / 真机验证事实，再设计**：读 `RuntimeCore` 确认"每次 CLI `new` 实例、跑完即焚"后，才避免凭空假设"常驻服务已存在"、在 P5 设计阶段凭文档想当然。
- **先做能验证的最小可行版本，真机跑通再往上加**：(c) 的降级路径即此思路。
- **评审建议（含 Claude / 翠花）按证据视角采纳，不来源降权**；不采纳须给理由反驳。
- **加外层包装时不顺手重构内层核心**：P6 给 `RuntimeCore` 包 HTTP 时只加薄包装、不动核心逻辑（start/stop/run/login/watchSession 保持现状）；发现内核硬伤先记 decisions-log 单独立项，不夹带在包装 PR 里（2026-08-06 对齐）。

---

## 7. claude 常驻浏览器必须 headed（headless 下不渲染输入框）

- **现象（2026-08-06 headed 真机验证发现）**：`/api/control/start` 默认 `core.start()`（headless）后，claude run 在 `openNewChat` / 输入阶段的 `page.waitForSelector('div[contenteditable="true"]')` 上 30s 超时（`BaseWebChatAdapter.ts:93`）；同路径 deepseek run 却正常返回干净中文。
- **根因**：claude.ai 在 headless 模式下不渲染可编辑输入框（反爬策略），selector 永不成立 → 超时。deepseek 反爬较弱，headless 也能渲染（→ 非全 provider 共性问题）。
- **修复**：HTTP 层 `control/start` 固定 `core.start({ headless: false })`（见 `RuntimeHttpServer.ts:94`）。本地桌面 runtime 接受常驻可见浏览器窗口。
- **验证**：headed 下 claude run 返回干净中文 markdown（无 mojibake）；`test-dual-track.ts:357` 即 `{headless:false, stealth:true}` 路径，与此一致。
- **对照**：headless 仍可服务于非浏览器型 / 弱反爬 provider 的 CLI 冷启动；但常驻 Core 的 start 端点一律 headed，避免 claude 类强反爬站点超时。
