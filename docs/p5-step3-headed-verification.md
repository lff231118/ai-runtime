# P5 Step 3 真机验证手册（headed）

> 配套 `docs/p5-step3-plan.md`。本步实现：GUI「启 / 停」按钮（经 HTTP control 端点）、off-screen 启动、以及 server 端 `ensureWatchers()` 重连（修复「启之前建立的旧 SSE 连接不重连 watcher」的 Gap）。
> 前置：带显示器的机器 + 真实登录态（`data/sessions/{provider}.json`）+ 代理（如用 gemini/claude 等需代理站点）。无头沙箱跑不了，必须真机。

---

## 0. 构建（每次改码后先 build）

GUI 改了 `src/gui/renderer.ts` + `src/gui/index.html`；server 改了 `src/server/RuntimeHttpServer.ts`；browser 改了 `src/browser/BrowserManager.ts`。
`npm run electron` 会自动触发 `preelectron`（= `npm run build` 编 TS + 拷 GUI 资产），但**显式 build 一次确认无编译错误更稳**：

```bash
cd d:/vscodeworkefile/workbuddy/ai-runtime
npm run build
```

---

## 1. 启动（两个终端）

**终端 A — 常驻 Core + HTTP 服务**（保持运行，看日志）：
```bash
npm run dev -- serve --port 8787
```
预期：`[airuntime] HTTP 服务已启动：http://127.0.0.1:8787`。

> 若提示 `EADDRINUSE`：先 `netstat -ano | findstr :8787` 找 PID，`taskkill /PID <pid> /F` 后再起。
> 代理：`set AIRUNTIME_PROXY=http://127.0.0.1:7897`（gemini 不走代理会 `ERR_CONNECTION_CLOSED`）。

**终端 B — 启动 GUI**（自动 build + 拷资产 + 拉起 Electron）：
```bash
npm run electron
```

GUI 窗口出现 → 「Core 已连接」（绿点）→ 「在线状态」区列出五 provider 三态。
此时**浏览器尚未启动**，状态多为「未登录」或「在线」（文件在=乐观 online）。

---

## 2. 验证清单（按序走，每一步对照预期）

### ✅ 场景 1 — 启（可见窗口）
1. 取消勾选「屏幕外启动」复选框（让窗口可见，便于确认）。
2. 点「启动」。
3. 预期：
   - 按钮变「启动中…」→ 稍候变「已启动」/显示「停止」（来自快照 `browserRunning:true`）。
   - **一个真实 Chromium 窗口弹出**（headed）。
   - 「浏览器控制」区文案变「浏览器运行中（常驻 headed）」。
   - 「在线状态」区各 provider 从「乐观 online」逐步变为**实时探测**结果（可能在线/已过期，取决于 session 是否有效）。

### ✅ 场景 2 — 启（屏幕外，默认）
1. 勾选「屏幕外启动」（默认即勾选）。
2. 先点「停止」关掉当前浏览器（见场景 3），再点「启动」。
3. 预期：
   - **桌面看不到 Chromium 窗口**，但任务栏出现一个 Chromium 条目（off-screen 非真隐藏，见 §4）。
   - 其余同场景 1（按钮状态、实时三态均正常）。
   - 终端 A 可能打印 `[browser] 屏幕外启动（offscreen）…`。

### ✅ 场景 3 — 停
1. 点「停止」。
2. 预期：
   - 按钮变「停止中…」→ 变「启动」/「停止」禁用。
   - Chromium 窗口关闭（任务栏条目消失）。
   - 「浏览器控制」文案回「浏览器未启动」。
   - 「在线状态」三态回到 `never_logged_in`（无 session 文件时）或乐观 `online`（有文件时）。
   - 终端 A 不再有该 browser 的 activity。

### ✅ 场景 4 —**核心证据：watchSession 报错消失**（旧连接恢复）
1. **先开 GUI（浏览器未启），让它连上 Core（旧 SSE 连接建立）**。
2. 观察终端 A —— **此时不应再刷** `[airuntime] watchSession xxx 启动失败（browser 可能未启动）`（Step 2 真机里这条警告会污染终端；Step 3 改为浏览器未跑时静默）。
3. 在 GUI 点「启动」。
4. 预期：终端 A **全程不出现** `watchSession 启动失败`；DevTools Console（GUI 内）也无该错。
   → 证明 server 端在 `control/start` 后**主动重连 watcher 并广播**，旧 SSE 连接无需关窗重开即恢复（这是 Step 3 是否修对的核心标准）。

### ✅ 场景 5 — 启前旧连接恢复（Gap 修复验证）
1. 关 GUI 窗口（B 终端 Electron 退出）。
2. 重新 `npm run electron` 开 GUI，**不点启**，等 2 秒。
3. 点「启动」。
4. 预期：同场景 4 —— 报错不出现 + 实时三态在「启之前就建立」的旧连接上正确出现。验证 Gap 已修。

### ✅ 场景 6 — 关窗重开（无孤儿）
1. 启着浏览器时点 GUI 关闭（X）。
2. 检查：
   - 终端 B 的 Electron 进程退出（`npm run electron` 回到提示符）；无残留 `electron.exe` 孤儿。
   - 端口 8787 仍被终端 A 的 serve 占用（Core 常驻，符合设计）；`netstat -ano | findstr :8787` 仍有 listen。
3. 重新 `npm run electron` 应能再次连上（复用 Core）。

### ✅ 场景 7 — 多客户端一致性（control/start 广播）
1. GUI 开着、浏览器未启。
2. 另开终端 C：`curl -X POST http://127.0.0.1:8787/api/control/start -H "Content-Type: application/json" -d "{\"offscreen\":true}"`
3. 预期：GUI 按钮**自动**从「启动」变「已启动/停止」（无需手动刷新）—— 因为 server 在 `control/start` 后广播了含 `browserRunning:true` 的快照。

---

## 3. 端口 / 孤儿清理（验证完或中途卡住时）

```bash
# 看端口占用
netstat -ano | findstr :8787
# 杀占用进程（替换 <pid>）
taskkill /PID <pid> /F
# 确认无 electron 孤儿
tasklist | findstr electron
```

---

## 4. 已知限制（本期不处理，记录在 plan §8）

- **off-screen 不是真隐藏**：`--window-position=-32000,-32000` 仅移出可见区域，任务栏 / 虚拟桌面切换仍可见。真隐藏需虚拟显示器（xvfb/Windows 沙盒），超本期。
- **单 browser 实例**：启 / 停影响全局（GUI 与 CLI 共享同一 Core browser），符合架构设计，非 bug。
- **GUI 停止 vs 并发 CLI run 无互斥（已接受风险）**：若 GUI 点「停」的同时 CLI 正经同一 Core 跑 `run`，浏览器被中途关闭，那次 `run` 以非优雅方式失败（无明确错误提示）。CLI `run` 是真实在用路径，此为当前架构下真实存在、尚未被踩到的并发风险；单机单用户场景接受，待真实踩到再评估。

---

## 5. 通过判定

场景 1–7 全部符合预期，且**终端 A 全程不出现 `watchSession 启动失败` 警告** → Step 3 真机验证通过，可进入提交。
若有任何一项不符，把终端 A/B 日志 + GUI 截图发我，定位后再修。
