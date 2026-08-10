# P5 Step 3 — Claude 评审采纳项 真机验证手册

> 配套 `docs/p5-step3-plan.md` §8、`docs/p5-step3-review-summary.md` §10。
> 本手册专门验证 Claude 评审的 4 项采纳（① 停确认 / ② ensureWatchers 区分失败 / ③ 维持现状 / 组合风险自愈）。
> 宗旨：**能服务端断言的自动抓日志，GUI 视觉项写清每一步预期**——跑完你不用贴终端，我直接读 `data/debug/step3-review-*.json`。

---

## 0. 两种验证路径

| 路径 | 覆盖 | 谁来跑 | 证据去哪 |
|---|---|---|---|
| **A. 自动 harness** `src/debug/verify-step3-review.ts` | ② 前半(运行态不刷空 warn)、② 后半(坏 session 才 warn)、① 的 server 侧 stop 闸门、⑥ 自愈 | 你在带屏机器跑一条命令 | `data/debug/step3-review-<时间戳>.json`（我 Read） |
| **B. 人工 GUI 步骤** | ① 的 `window.confirm` 弹窗文案、③ 关窗→quit 无孤儿、⑤ GUI「操作日志」区渲染 | 你开 `npm run electron` 手动点 | 你目测 + 可选截图 |

两条路互补。**A 跑完 → 把 json 路径发我（或直接说「跑完了」，我 glob 最新一份 Read）→ 我核对结论 → 走审查提交。** B 的视觉项你在 A 之前或之后做都行，做的时候按下面步骤逐项对照即可。

---

## 1. 前置（A、B 通用）

带显示器的机器 + 真实登录态 + 代理。无头沙箱跑不了（headed Chromium 必须可见窗口）。

```cmd
cd /d d:\vscodeworkefile\workbuddy\ai-runtime
set AIRUNTIME_PROXY=http://127.0.0.1:7897
:: 首次或依赖变动后：npm install
:: 国内 Electron 下载慢可加：set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
```

登录态：`data/sessions/{qwen,deepseek,claude,chatgpt,gemini}.json` 至少要有 `claude.json`（T2 需要它来构造坏 session；其余缺失不影响 T1/T3）。

---

## 2. 路径 A — 自动 harness（重点：②、⑥、① server 侧）

```cmd
node_modules\.bin\tsx.cmd src\debug\verify-step3-review.ts
```

它自管一个 Core（端口 `8799`，不碰你可能在跑的 `8787` GUI Core），依次跑：

- **T1 baseline**：`POST /api/control/start {offscreen:true}` → 期望 HTTP 200 + `browserRunning:true`，且在「浏览器已运行」后**不出现**任何 `watchSession 启动失败` warn（证明 ② 前半：Gap 修复后不再为「未启动」刷无意义噪音）。
- **T2 warn**：备份并破坏 `claude.json`（写非法 storageState 形状）→ `control/stop` 清旧 watcher → 再 `control/start` → 期望抓到**唯一一条** `[airuntime] watchSession claude 启动失败（浏览器已运行，疑似 session 文件损坏或探测逻辑异常）：…`，且**只在 running 态出现**（证明 ② 后半：确实区分了两种失败）。跑完立即恢复 `claude.json`。
- **T3 stop**：`control/start` → `control/stop` → 期望两次都 HTTP 200，且 `stop` 返回 `browserRunning:false`、`core.isBrowserRunning===false`（证明 ① 的 server 侧闸门正确，GUI 的 confirm 只是前置闸）。
- **T4 自愈**：独立 headless 浏览器 + `intervalMs=800` + `homeUrl` 指向不可达地址（每次 `goto` 立即 `ECONNREFUSED` 模拟坏状态）→ 计数 `newPage` 调用，期望 **≥2**（初始 1 次 + 连续失败达阈值 3 后重建 1 次），证明 ⑥ 常驻 page 坏了能自愈、不会永久静默卡死。

跑完输出 `data/debug/step3-review-<时间戳>.json`，含 `summary`（通过数/总数）、四项 `results`、`capturedWarns`（warn 原文）、`fullLog`（完整日志缓冲）。**把路径发我，或直接说「跑完了」让我 glob 最新一份 Read。**

> 注意：T1/T2 的 `control/start` 会按真实行为立刻为每个 provider 起 watcher 并导航 homeUrl（真实网络，与 GUI 一致）。这是预期副作用，不是 bug；若有 provider session 过期会显示 `expired`，不影响 warn 测试。

---

## 3. 路径 B — 人工 GUI 步骤（重点：① 弹窗、③ quit、⑤ 渲染）

开两个终端：

**终端 A（常驻 Core）**：`npm run dev -- serve --port 8787`
**终端 B（GUI）**：`npm run electron`

### 步骤 1 — 启（屏幕外 / 可见）

1. GUI 勾选「屏幕外启动」（默认勾选）→ 点「启动」。
   - **屏幕外预期**：桌面看不到 Chromium 窗口，但任务栏出现一个 Chromium 条目（off-screen 非真隐藏，`--window-position=-32000,-32000`）。
   - **可见预期**（取消勾选再启）：一个真实 headed Chromium 窗口弹出。
   - 按钮变「已启动/停止」；「在线状态」区从乐观 `online` 逐步变为实时探测结果；终端 A 出现 `control/start` + `[browser] 屏幕外启动` 日志。

### 步骤 2 — 停（Claude ① · 二次确认）⭐GUI 视觉

1. 点「停止」。
2. **预期弹原生确认框，文案必须逐字为**：
   > `停止浏览器可能会中断正在进行的 CLI 请求，确定要停止吗？`
   （该文案已在 `src/gui/renderer.ts` `stopBrowser()` 内 `window.confirm(...)` 源码核验一致。）
3. 点「取消」→ 浏览器**不关**、按钮不变。
4. 再点「停止」→ 点「确定」→ 浏览器关闭、任务栏条目消失、按钮回「启动」。
   → 证明 ① 的低摩擦危险动作加了二次确认闸。

### 步骤 3 — 关窗（Claude ④ · quit 无孤儿）⭐GUI 视觉

1. 浏览器启着时点 GUI 关闭（X）。
2. 检查：
   - 终端 B 的 Electron 进程退出（`npm run electron` 回到提示符）；`tasklist | findstr electron` 无残留孤儿。
   - 若 Core 是 GUI 新拉的，端口 8787 随 quit 清理：`netstat -ano | findstr :8787` 应为空。
   → 证明 ④ `window-all-closed` 已改 `cleanup()+app.quit()`（旧实现故意 no-op 留孤儿）。

### 步骤 4 — 三态 + ensureWatchers warn（Claude ②）⭐两段都验

此步的**服务端断言已由 harness T1/T2 覆盖**，这里给人工在 GUI 侧对照的版本：

1. **前半（Gap 修复）**：GUI 连上 Core（浏览器未启）→ 终端 A **不应刷** `watchSession 启动失败`；点「启动」后全程也不出现 → 旧连接无需关窗重开即恢复实时三态。
2. **后半（真实失败可见）**：关闭 GUI，备份 `data\sessions\claude.json`，`move data\sessions\claude.json data\sessions\claude.json.bak`，重开 GUI 点「启动」→ ≤60s 内终端 A 应出现一行 `console.warn('[airuntime] watchSession claude 启动失败（浏览器已运行，疑似 session 文件损坏或探测逻辑异常）…')`。**关键判定：warn 只在「浏览器已运行但仍失败」出现；未启动时静默。**
3. 恢复：`move data\sessions\claude.json.bak data\sessions\claude.json`。

### 步骤 5 — 操作日志（⑤）⭐GUI 渲染

1. GUI「操作日志」区应逐行显示 `→ POST /api/control/start`、`← HTTP 200`、`→ POST /api/control/stop`、`← HTTP 200` 等原文。
2. 与终端 A 的 `control/start` / `control/stop` / `[browser]` 日志**逐条对账一致**（server 侧日志 harness T1/T3 已抓到，GUI 仅是镜像渲染）。
   → 证明 ⑤ 双侧核对操作正确性 + 返回结果已落地。

### 步骤 6 — 自愈（组合风险 ⑥）

正常态不触发，无需专门制造故障。轻量确认即可：harness T4 已用加速用例证明「连续失败达阈值丢弃重建」逻辑成立；`tsc` 通过 + `failCount` 成功即清零的逻辑自洽。想手动观测：可删某 provider session 使其持续 `unknown`，观察控制台不出现「永久卡死无输出」、3 周期后 page 被重建。

---

## 4. 通过判定 / 收尾

- **路径 A**：`step3-review-*.json` 的 `summary.passed === total`（默认 4 项全过；若缺 `claude.json` 则 T2 标 skip 不算 fail）。
- **路径 B**：步骤 2 确认框文案逐字一致、步骤 3 无孤儿、步骤 5 日志对账一致。
- 两项都过 → 我把证据收口，走严谨审查（`git ls-files` / `check-ignore` 确认 `data/*.json` 忽略 / 仅扫已跟踪泄露 / `ls-remote` 核对 SHA）→ `git add` 5 文件（`SessionWatcher.ts` `renderer.ts` `RuntimeHttpServer.ts` `p5-step3-plan.md` `p5-step3-review-summary.md` + 新增 `verify-step3-review.ts` 是否入库待定）→ commit + push。

> `verify-step3-review.ts` 是否纳入本次提交？它属验证工具、非功能代码；默认建议入库（方便日后回归），若你不想带它进仓说一声，我单独处理。
