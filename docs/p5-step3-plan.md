# P5 Step 3 预备 — 启按钮 + off-screen 可见性 + watchSession 两态修复

> 预备阶段文档（与 Step 2 同节奏）：先摸代码现状、列架构选项与风险、**不写实现代码**，待确认后再动手。
> 实证来源：本次已读 `RuntimeHttpServer.ts` / `SessionWatcher.ts` / `BrowserManager.ts` / `RuntimeCore.ts` / `cli/index.ts` / GUI 四件套 / `docs/p5-gui-architecture.md` / `docs/decisions-log.md`，以下结论均来自代码，非假设。

> **状态确认（用户 2026-08-07 拍板）**：① off-screen 语义 = 浏览器窗口屏幕外启动（真实 headed，非 Electron GUI 面板）；② 采用 **Option A**（GUI 全经 HTTP control 端点，server 端补 `ensureWatchers()` 重连），理由同 §3——复用 Step 2 已验证链路、零改动 `main.ts`/`preload.ts`。以上两点即进入实现。

---

## §1 代码现状摸排（实证）

### 后端已有、但 GUI 尚未接的能力
- `POST /api/control/start` → `core.start({ headless: false })`，返回 `{ ok, browserRunning }`（`RuntimeHttpServer.ts:94`，`decisions-log.md §8` 已定 headless:false）。
- `POST /api/control/stop` → `core.stop()`（`RuntimeHttpServer.ts:101`）。
- `GET /api/health` 返回 `browserRunning: core.isBrowserRunning`（`RuntimeHttpServer.ts:81`）。
- 两端点已带 `Access-Control-Allow-Origin: *` → **渲染层可直接 `fetch` localhost，无需新增 IPC，零改 `main.ts`/`preload.ts`**。

### watchSession 两态行为（本次预备核心要摸清的部分）
`openStatusStream`（`RuntimeHttpServer.ts:157`）在**每次 SSE 连接建立时**跑一次 watcher 启动循环：
```
for name of providers:
  if providerWatchers.has(name) continue;   // 已成功的不再建
  try:
    watcher = core.watchSession(name, cb)     // 内部 browser.newContext
    providerWatchers.set(name, watcher)
  catch e:
    console.warn('[airuntime] watchSession ${name} 启动失败（browser 可能未启动）')
```

| 浏览器状态 | `core.watchSession` 行为 | 结果 |
| --- | --- | --- |
| **未启动**（Step 2 真机所见） | `browser.newContext` → 抛错（`BrowserManager.instance` 未 launched）→ 被 `catch` | 刷 `watchSession 启动失败` 警告；该 provider 的 `liveStatus` 始终 `undefined` → 聚合三态走「文件在=乐观 online」 |
| **已启动** | `newContext` 成功 → `SessionWatcher.start` 周期探测 → `onChange` 更新 `liveStatus` → `broadcastStatus` | 实时三态正确流转 |

### 🔴 当前致命 Gap（Step 3 必须修）
watcher 启动循环**只在连接建立时跑一次**。若 SSE 连接在「浏览器未启动」时建立（当前 Step 2 总是这样，因为浏览器只在用户按「启」后才起），之后用户按「启」使浏览器启动，**这条旧 SSE 连接不会重连 watcher**——`providerWatchers` 里该 provider 从未写入，`has(name)` 永远 false，但旧连接的循环早已结束、不会再跑。结果：**按「启」后 `watchSession` 报错路径不消失，实时探测也不恢复**（除非用户关窗重开 GUI 建立新 SSE）。这正是用户要求「按下启后 watchSession 报错应消失/切正常探测」要解决的。

---

## §2 目标范围（Step 3 边界）

**做**：
1. GUI「启 / 停」按钮 → 调 `control/start|stop`。
2. off-screen 可见性开关 → `control/start` 带 `offscreen` 标志，浏览器以「真实 headed 但屏幕外」方式启动。
3. **按「启」后 watchSession 报错路径消失、实时探测恢复**（server 端 watcher 重连 + 广播）。
4. GUI 反映 `browserRunning`（按钮状态机 + 状态区文案）。

**不做**（不在 Step 3）：
- `run` 执行、登录流程（CLI 已有，后续 PR）。
- 多 browser 实例 / 每 provider 独立窗口（单实例设计，见架构文档）。

---

## §3 架构选项

### Option A（推荐）：GUI 全经 HTTP control 端点，server 端补 watcher 重连
- 启/停/状态：渲染层直接 `fetch('http://127.0.0.1:port/api/control/start')`（CORS * 已开、localhost 不被代理拦、无 CSP —— 三个前提 Step 2 已实证）。
- server 端新增 `ensureWatchers()` 统一方法，在**新 SSE 连接 / control/start 成功 / control/stop 后**三处调用，消除「旧连接不重连」Gap。
- **改动文件**：`renderer.ts` + `index.html`（GUI 侧）+ `RuntimeHttpServer.ts` + `BrowserManager.ts`（server 侧）。`main.ts`/`preload.ts` 零触碰。

### Option B（否决）：GUI 经 main 进程 spawn browser
- 违反 `docs/p5-gui-architecture.md §8.1` 边界纪律（GUI 只经 HTTP 与 Core 通信，不直启 browser）。且会重复一份 browser 生命周期管理，与 `control/start` 双轨冲突。**否决**。

### 选 A 的理由（从代码事实推出，非先拍架构）
- `control/start|stop` + `CORS *` 已存在 → 渲染层直连零新增基础设施。
- `EventSource` 直连 localhost 已在 Step 2 真机验证通过（无 CSP、无代理拦）→ `fetch` 同源控制端点同理可信。
- 与 Step 2「渲染层直连」架构一致，认知负担最低，符合「不在已验证链路上硬加 IPC」的纪律。

---

## §4 watchSession 两态行为（用户明确要求单列，与「启」放一起看）

两者在**同一个改动里交互**，计划不当成两件独立事：

```
用户按「启」
  → POST control/start → core.start(headless:false[, offscreen])
  → browser.isBrowserRunning 变 true
  → server ensureWatchers() 对所有 SSE 连接重跑 watcher 启动循环
  → watchSession 这次 newContext 成功（browser 已在跑）
  → 之前「启动失败」的报错路径不再触发
  → liveStatus 开始被实时更新 → broadcastStatus 推送真实三态
```

- **未启动态的正确行为**：不报错刷屏，而是「安静等待」——旧实现把 `watchSession` 抛错当 `console.warn` 噪音，Step 2 真机里它污染了终端。Step 3 改为：未启动时**不尝试 watchSession**（或尝试后静默），只在 `browserRunning` 变 true 时才 `ensureWatchers()`。
- **已启动态的正确行为**：`ensureWatchers()` 成功建 watcher → 实时探测。
- **切换的触发点**：`control/start` 成功那一刻（不是 GUI 轮询发现），server 主动重连 + 广播，保证即使 GUI 的 SSE 是「启之前」建立的旧连接，报错也会消失、探测也会恢复。

> 关键：修复点是 **server 端在 start 时主动重连 watcher 并广播**，而不是指望 GUI 关窗重开。GUI 按「启」后**无需手动重开 EventSource** 即可看到报错消失——这是判定 Step 3 是否修对的核心标准。

---

## §5 实现清单（仍为计划，不写码）

### Server（`RuntimeHttpServer.ts`）
- 抽出 `private ensureWatchers()`：遍历 `providerNames`，对 `!providerWatchers.has(name)` 且 `core.isBrowserRunning` 的 provider 尝试 `core.watchSession`；失败静默（不再 `console.warn` 刷屏，避免未启动态噪音）。
- `openStatusStream` 调用 `ensureWatchers()`（取代内联循环）。
- `POST /api/control/start`：`await core.start(...)` 后调用 `ensureWatchers()` + `broadcastStatus()`（**重连 + 广播，消除 Gap**）。
- `POST /api/control/stop`：先 `providerWatchers.forEach(w => w.stop()); providerWatchers.clear()`，再 `core.stop()`，再 `broadcastStatus()`（清悬空 watcher，避免 stop 后 ctx 失效仍持有）。
- `start` 读取 body `{ offscreen?: boolean }` 透传给 `core.start({ headless: false, offscreen })`。
- 状态快照加顶层字段 `browserRunning: core.isBrowserRunning`（单一 SSE，GUI 无需新端点即可驱动按钮状态）。

### Browser（`BrowserManager.ts`）
- `BrowserManagerOptions` 加 `offscreen?: boolean`。
- `launch` 时若 `offscreen`，chromium args 追加 `--window-position=-32000,-32000`（真实 headed、屏幕外；满足 claude 等反爬需可见浏览器，但不占用户屏幕）。`headless` 仍 `false`。

### GUI（`renderer.ts` + `index.html`）
- 新增「启 / 停」按钮 + 「屏幕外启动」开关（checkbox/toggle）。
- 按钮状态机：`idle`（显示「启」）/ `starting`（禁用，显示「启动中…」）/ `running`（显示「停」+ 禁用启）/ `stopping`。
- 点「启」：`fetch POST control/start { offscreen: toggle勾选 }` → 成功后等快照 `browserRunning===true` 切 `running`。
- 点「停」：`fetch POST control/stop` → 快照 `browserRunning===false` 切 `idle`。
- 从 status 快照读 `browserRunning` 驱动状态机（覆盖「别的客户端启/停了本 browser」的场景）。
- off-screen toggle 为 GUI 局部偏好（建议 `localStorage` 持久化），每次「启」都带上当前值。
- **不动** EventSource 既有逻辑（守卫/幂等/背压/重连/生命周期均沿用 Step 2）；server 重连后快照自动带来实时三态，无需 GUI 重开。

### 不改
- `main.ts` / `preload.ts`：渲染层直连 HTTP 已证可行（Step 2），无需新增 IPC 通道。

---

## §6 风险逐条处理（用户要求「列清楚风险」）

| # | 风险 | 本期处理 |
| --- | --- | --- |
| 1 | **off-screen 平台差异**：`--window-position=-32000,-32000` 在多显示器 / 高 DPI / 不同 OS 下可能仍部分可见 | 作为**已知限制**记录（任务栏/Task View 仍可见，非真隐藏）；不追求完美隐藏。真隐藏需虚拟显示器，超出本期。文档注明 |
| 2 | **启 竞态**：连点两次启 / 启过程中关窗 | 按钮状态机 `starting` 期间忽略点击 + disabled；`window-all-closed` 仍不退出 app（Step 1 纪律），启中关窗时 start 仍在后台完成 |
| 3 | **stop 后 watcher 悬空**：当前 `control/stop` 不清 `providerWatchers`，watcher 持失效 ctx | `control/stop` 先 `forEach(stop)` + `clear()` 再 `core.stop()` |
| 4 | **off-screen toggle 与启 的交互**：浏览器已运行时改 toggle 不生效 | GUI 提示「修改需重启浏览器」；或强制「启」永远用当前 toggle 值（stop 后重启即生效）。采用后者（更简单、符合「启=读当前偏好」） |
| 5 | **browserRunning 在 GUI 的呈现**：按钮状态需自动跟随 | 状态快照加 `browserRunning` 字段（单 SSE，无新端点），GUI 读它驱动状态机 |
| 6 | **启 后 watchSession 报错消失（核心交互）** | server `ensureWatchers()` 在 `control/start` 成功后重连 + 广播；未启动态静默不刷 warn |
| 7 | **CSP** | 已实证 `index.html` 无 CSP meta、`main.ts` 无响应头 CSP（`EventSource`/`fetch` 不受限），延续 Step 2 结论，不重查 |
| 8 | **端口守卫/幂等** | 沿用 Step 2（`EventSource` 逻辑不变）；新增的 `fetch` 控制端点走 `core:status` 已带 `port`，无新增端口风险 |

---

## §7 验收清单（headed，待实现后跑）

1. **启（可见）**：点「启」→ 可见 Chromium 窗口弹出 → 按钮转「运行中」/显示「停」→ 五 provider 三态从「乐观 online」变为真实探测（不再刷 `watchSession 启动失败`）。
2. **启（屏幕外）**：勾「屏幕外启动」→ 点「启」→ 窗口出现在屏幕外（任务栏可见、桌面不可见）→ 探测仍正常。
3. **停**：点「停」→ 浏览器关闭 → 按钮回「启」→ 三态回到 `never_logged_in`（无 session 文件时）/ 乐观 online。
4. **watchSession 报错消失（关键证据）**：启之前已开 GUI（旧 SSE 连接），启之后**终端 A 不再刷 `watchSession 启动失败`**，DevTools console 也无该错 → 证明 server 端重连生效（非 GUI 重开）。
5. **启前旧连接恢复**：刻意「先开 GUI → 等 2s → 再点启」→ 报错消失 + 实时三态出现（验证 Gap 已修）。
6. **关窗重开**：验证无孤儿 `EventSource` / 无残留 `electron.exe` / 端口 8787 干净。
7. **多客户端一致性**：CLI `curl control/start` 后，GUI 按钮自动变「运行中」（验证 `browserRunning` 快照广播）。

---

## §8 备选 / 已知限制（避免文档滚雪球，只记有实际价值的）

- **off-screen 不是真隐藏**：`--window-position` 仅移出可见区域，任务栏/虚拟桌面切换仍可见。若未来要「完全不可见」，需虚拟显示器（如 `xvfb`/Windows 沙盒），超出本期。
- **单 browser 实例**：启/停影响全局（所有 GUI/CLI 客户端共享同一 Core browser），符合架构文档设计，非 bug。
- **off-screen 偏好持久化**：`localStorage` 存 GUI 侧，server 无状态；每次「启」带当前值即可，无需新增 settings 端点（settings 热更新已在 `control/settings` 标 501 后续）。
- **GUI 停止与并发 CLI run 无互斥（已接受的已知风险）**：单一共享 browser 实例下，若 GUI 点「停」的同时 CLI 正经同一 Core 跑 `run`，浏览器会被中途关闭，导致那次 `run` 以非优雅方式失败（无明确错误提示）。CLI `run` 是真实在用路径（`fb4031e` 验证即实例），故此为当前架构下**真实存在、尚未被踩到**的并发风险，非纯粹假设。按「不为未验证需求预建」原则，本期不加深锁/保护；单机单用户场景下接受，待真实踩到再评估。性质与「单 browser 实例、启停影响全局」同条。
- **常驻 page 坏状态自愈（Claude 评审组合风险 → 已采纳落地）**：Option B 常驻 page 可能因导航卡死 / crash / 被重定向进入坏状态而**永久静默卡死状态面板**。已在 `SessionWatcher` 加连续失败计数（阈值 3 次）丢弃并重建常驻 page 实现自愈；顺带把 `ensurePage()` 移进 `try`，修掉 `newPage` 抛错漏到 `setInterval` 成未捕获 rejection 的隐患。阈值取 3 是为避免偶发瞬时异常误触发重建、也避免坏状态长期不被发现。
- **watcher 探测页与用户 off-screen 开关解耦（Claude 评审第③点 → 已拍板：维持现状、记为已知限制，不做重构）**：Claude 建议探测页「始终屏幕外、与用户 offscreen 开关解耦」，以免探测页意外闪现到用户屏幕。但当前 `offscreen` 是 `BrowserManager.launch` 的**全局参数**（一个 browser 实例一个 launch 选项），`watchSession` 经 `core.watchSession` 建的 context 无法单独 per-context 设 offscreen——即探测页与执行浏览器共用同一 launch 的 offscreen 设置，无法独立于用户开关。要做严格解耦需改 `BrowserManager` 支持 per-context offscreen（launch 时不再全局决定，改为 newContext 时按 context 指定，大概率还要引入 CDP 移动窗口），属架构调整、突破 §8.1「禁动 launch 逻辑」边界，须单独立项。经成本收益评估（用户 2026-08-10 拍板）：该瑕疵**仅用户主动关掉 offscreen 时出现**，且此时探测窗口本身闲置、不交互，不构成正确性问题或误操作风险（与"手滑关闭常驻 page"那类真实风险不同——后者已被组合风险自愈兜住），**性价比不足，维持现状**。探测页可见性跟随用户 offscreen 开关（关屏幕外时探测页与执行浏览器同屏可见，但仅 goto 复检不交互，闪现概率极低）。完整技术论证见 `docs/p5-step3-review-summary.md` §10.3。

---

*本计划由 Senior Developer 编写（P5 Step 3 预备）。Claude 反馈的「Step 1 学费 ≠ Step 2 风险」纪律延续：本次 Step 3 的 watchSession 两态 + off-screen 是**又一类**运行时交互坑（server 状态变更 ↔ 客户端长连接重连），与 Step 1/2 的「通信建立 / 持续通信维护」性质不同，已逐项列清处理，不在真机现场才暴露。*
