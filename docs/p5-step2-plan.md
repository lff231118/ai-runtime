# P5 Step 2 计划：在线状态区（消费三态聚合 SSE）

> 状态：计划阶段。依据是 **2026-08-07 从源码实测**的端点契约，非记忆。
> 来源：`src/server/RuntimeHttpServer.ts:141-228`（SSE 端点）、`src/gui/main.ts:94-127`（渲染层已拿到 port）、`src/session/SessionWatcher.ts:4`（`SessionStatus` 内部维度）。

---

## 1. 端点契约（实测，本次验证主体 = 传输链路，非后端行为）

- **URL**：`GET /api/stream/status`
- **响应头**：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`Connection: keep-alive`、`Access-Control-Allow-Origin: *`
- **消息格式（唯一一种）**：
  ```
  data: {"type":"snapshot","providers":[{"name":"qwen","status":"online"},{"name":"deepseek","status":"expired"},...]}

  ```
- **三态枚举（HTTP 层聚合）**：`'never_logged_in' | 'online' | 'expired'`
  - 内部 `SessionStatus` 原始维度：`'online' | 'offline' | 'unknown'`（`SessionWatcher.ts:4`），HTTP 层聚合成三态。
- **推送时机**：① 连接建立即推初始全量快照；② 任一 provider 的 live 维度变化 → 重算全量并广播（**全量快照，非增量**）。
- **客户端数**：当前仅 GUI 一个消费端 → 流量天然低。

> ⚠️ **与 P6 的区别（Claude 点出的"验证主体不同"）**：P6 验证的是"后端多连接去重 + 三态流转是否正确"（验证主体=后端行为本身）；本次要验证的是"这条契约在**流式 IPC 转发链路**里会不会被破坏"（验证主体=传输链路）。不能因为都叫 SSE 就归并为同一件已做完的事。本报告第 3 节按此区分给出处理。

---

## 2. 传输架构决策

**关键事实**：`main.ts` 的 `pushStatus({connected, reused, port: PORT})` 已把真实端口带给渲染层（`main.ts:123-127`）。→ 渲染层拿到 `port` 即可自建 SSE，**无需新增 IPC 通道、无需共享常量文件**。

### 推荐：Option B — 渲染层直接用浏览器 `EventSource` 连 Core SSE

理由：
- **三个坑直接消除两个**：浏览器原生 `EventSource` 自动处理「重连」和「通道生命周期」，无需自写逻辑。
- 无需在 Node main 里写 SSE 客户端 / 帧解析 / 第二条流式 IPC 通道（代码量小、bug 面小）。
- CORS `*` 已开，渲染层读 `127.0.0.1` SSE 无跨域阻碍。

**CSP 核查（实测，非假设）**：`index.html` 全文无 `<meta http-equiv="Content-Security-Policy">` 标签；`main.ts` 的 `BrowserWindow` 也未通过 `session.webRequest.onHeadersReceived` / `setHeader` 注入响应头级 CSP，`webPreferences` 仅设 `preload` / `contextIsolation: true` / `nodeIntegration: false`（见 `main.ts:78-86`）。→ **EventSource 连 `127.0.0.1` 不受任何 `connect-src` 限制**，此阻塞源已**读代码确认排除**（非"假设没有"）。⚠️ 若日后给 `index.html` 加 CSP meta 或给 main 加响应头 CSP，**必须显式放行 `connect-src http://127.0.0.1:8787`**，否则会静默拒连、且报错表现是 devtools 的 `Refused to connect`（区别于代理拦截的超时），排查时别误判成 Option A 触发。

**唯一真实变量（实测后确认，非仅"标注"）**：渲染层（Chromium）连 `127.0.0.1` 是否被系统代理拦截。
- 缓解：Chromium 默认对 `localhost / 127.0.0.1` 走代理 bypass 规则，一般安全。
- **兜底（实测若被拦才走）**：Option A —— main 进程做 SSE 客户端（Node `fetch` 流式 + 手解 SSE 帧），`webContents.send('core:stream', snapshot)` 转发给渲染层。main 的 localhost 连通性 Step 1 已证（`fetch` health 通过，Node 不读 `AIRUNTIME_PROXY`，故不受代理影响）。此兜底是**已写好的备选路径**，真机若触发则启用，不会现场才想。

### 备选：Option A — main 代理 SSE（仅当 Option B 被代理拦时启用）
main 内开 SSE 客户端 → 解析 snapshot → `webContents.send('core:stream', snapshot)`；渲染层只消费 IPC。优点：彻底绕开渲染层代理不确定；代价：三个坑全部落在 main 的 Node 侧（见下表 A 列），代码更多。

---

## 3. 三个新坑逐条处理（本次明确，不等真机）

| 坑 | 性质（"持续通信状态维护"层面，与 Step 1"通信如何建立"不同类） | 本期处理（Option B 主路径） | 若走 Option A 兜底 |
|---|---|---|---|
| **背压** | provider 高频翻转 → 多次全量快照刷渲染层导致 layout thrash | 渲染层对 SSE `message` 做 ~150ms debounce / `requestAnimationFrame` 批处理后再更新 DOM；server 侧不改动。单消费端流量本就低，本期足够。 | 同左（main 转发前也可 debounce，但单消费端无意义，直接在渲染层 debounce 即可）。 |
| **重连** | Core 崩溃 / 网络抖动 → SSE 断 | **浏览器原生 `EventSource` 自动重连**，无需自写；额外：`onerror` → UI 打「状态流重连中…」徽标，`onmessage` 清除。 | main 内 `retry + 指数退避`；`res` close/error 后 1s 重连；窗口关闭则停。 |
| **通道生命周期** | 窗口关闭/重建 → 孤儿 SSE 或丢连 | 渲染层 `beforeunload`/`cleanup` 显式 `es.close()`；Step 1 已定「关窗不退出 app」，重建窗口时旧渲染层已销毁、EventSource 随之 GC，无孤儿。 | 把 SSE 客户端生命周期绑到 `mainWindow` 存在性：`closed` → 关客户端；重建 → 重开。 |

> 说明：Claude 那句"Step 1 付过的底层学费 Step 2 能少踩"隐含假设是"IPC 通信本身的坑同质"。本表证明不是——Step 1 修的是"进程间通信**怎么建立**"（preload 加载、初始推送时序）；Step 2 面对的是"持续通信状态**怎么维护**"（背压、重连、通道生命周期），两类不同性质。选项 B 用对工具（浏览器 EventSource）把后两个变浏览器原生行为，是"别用同类经验默认套用"的具体落地。

---

## 4. 实现改动清单（待 go-ahead 才动）

- **`renderer.ts`**：收到 `core:status`(`connected:true, port`) 后建 `new EventSource('http://127.0.0.1:'+port+'/api/stream/status')` → 解析 `snapshot` → 渲染状态区；加 debounce + `onerror` 重连徽标 + `beforeunload` 关连。
  - **⚠️ 时序守卫（Step 1 Bug 7 同类，本次显式防）**：建 `EventSource` 的前置条件是 `payload.connected === true && typeof payload.port === 'number'`；**缺 `port` 绝不开连**（含 `core:ping` 回包，已确认 `main.ts:136` 也带 `port`）。`pushStatus`（`main.ts:95-104`）会因 `did-finish-load` **双发** `core:status` → 渲染层**必须幂等**：开新连前先 `es?.close()` 关旧连，杜绝双 `EventSource` 孤儿。
- **`index.html`**：新增「在线状态」区块（每 provider 一行：名称 + 三态色点 + 文案；三态配色：`online` 绿 / `expired` 红 / `never_logged_in` 灰）。
- **不改**：`main.ts`、`RuntimeHttpServer.ts`、`preload.ts`（直连用 `window.EventSource`，无需桥接）。
- **(仅 Option A 兜底时)**：改 `main.ts` + `preload.ts` + 新增 Node SSE 客户端模块。

---

## 5. Step 2 验收（headed 真机）

1. 场景 A/B 起 GUI → 状态区逐 provider 显示三态色点，与 `curl /api/stream/status` 返回的 snapshot 一致。
2. 杀掉场景 A 的 serve → 状态区弹「重连中」徽标；重启 serve → 自动恢复绿点。
3. 关窗重开 → 无孤儿 SSE / 端口正常（`netstat -ano | findstr :8787` 仅 serve 自身）。
4. **顺带验证渲染层 localhost 不被代理拦**（若拦 → 启用 Option A 兜底，不现场改方案）。
5. **⚠️ 端口就绪时序边界（Step 1 Bug 7 同类，主动测、不等现形）**：GUI 打开后、`core:status` 尚未推送前，**不得**出现 `EventSource` 连接（devtools Network 不得有指向 `127.0.0.1:undefined` 的请求）；用户手速极快切 tab / 点「重新检测」也不触发 `undefined`-port 建连。验证手段：① 故意在 `pushStatus` 前加人工延迟（或断点）模拟延迟到达，确认状态区停在「正在连接」且无 SSE 连接；② 重复收到 `core:status` 时 Network 只应有**一个** `EventSource` 连到 `/api/stream/status`（幂等守卫生效，无双连）。

---

*本计划由 Senior Developer 编写，对应 P5 Step 2 预备。Claude 反馈中"底层学费已付过→Step 2 风险低"的判断已修正为：后端稳 ≠ IPC 稳，三个持续通信坑已逐条列出处理。补充（用户复核）：① CSP 经读 `index.html`/`main.ts` 实测排除（非假设），日后加 CSP 须放行 `connect-src http://127.0.0.1:8787`；② 端口就绪时序边界（Step 1 Bug 7 同类）已显式加前置守卫 + 幂等 + 验收第 5 条，不等真机现形。*

---

## 6. 实现记录 + 本地验证（2026-08-07，go-ahead 后）

### 已落地代码（仅 `renderer.ts` + `index.html`）
- `renderer.ts`：保留 Step 1 连通渲染；新增 `openStream(port)`（建 `EventSource` + `onmessage` 解析 snapshot + `onerror` 重连徽标）、`scheduleRender`（rAF 批处理背压）、`closeStream`（`beforeunload` 关连）；`onCoreStatus` 内做**时序守卫 + 幂等开门**。
- `index.html`：新增「在线状态」区块（`#stream-badge` 重连徽标 + `#provider-list` 三态色点列表 + 对应 CSS）。

### 本地验证（沙箱，Node 22.22.2 + 最小 stub 跑编译产物）
- `tsc` 双 tsconfig 退出 0；`dist/gui/renderer.js` 已编入守卫/幂等/rAF/beforeunload。
- **逻辑实测**（stub `EventSource`/`requestAnimationFrame`/`document` 后 `eval` 编译产物）：
  - TEST1 缺 port 连通 → `esOpenCount=0`（**时序守卫生效，不开 `127.0.0.1:undefined`**）
  - TEST2 有 port 连通 → 建 1 个 `http://127.0.0.1:8787/api/stream/status`
  - TEST3 双发（did-finish-load）→ 新开 1 + 关旧 1，最终存活仅 1 个（**幂等，无双 EventSource 孤儿**）
  - TEST4 断连 → 关闭现有
  - 结论：两道盲区对应的机制在本地逻辑层已实证通过；**Electron GUI / 真机 SSE 行为不在沙箱能力内**，以下 headed 项仍待用户机器验证。

### 待用户 headed 真机验证（未做，等贴回）
- 验收 1：场景 A/B 起 GUI → 状态区三态色点与 `curl /api/stream/status` 一致。
- 验收 2：杀 serve → 弹「重连中」徽标；重启 → 自动恢复。
- 验收 3：关窗重开 → 无孤儿 SSE（端口仅 serve）。
- 验收 4：localhost 不被代理拦（若拦 → Option A）。
- 验收 5：时序边界（延迟 pushStatus 无 undefined 连接；重复到达仅 1 个 EventSource）。

> 提交纪律：改动尚**未 commit**（review-first），等 headed 验证通过、用户确认再 push。
