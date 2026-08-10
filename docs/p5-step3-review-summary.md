# P5 Step 3 回顾与总结（供 Claude 评审）

> 评审入口文件。对应 commit `1d940f3`（已 push 到 master，`629e980..1d940f3`）。

## 1. 目标
在 P5 GUI（Electron + Core HTTP 服务）上加「浏览器启/停控制」+「屏幕外启动」选项。前置：Step 1 打通 GUI↔Core 连接，Step 2 加了在线状态 SSE 面板（三态聚合）。Step 3 让 GUI 能真正启动/停止那个常驻的 headed 浏览器。

## 2. 架构前提（来自 `docs/decisions-log.md`）
- **单一共享 browser 实例**：GUI 和 CLI 都打同一个 Core（端口 `127.0.0.1:8787`，单实例复用）。
- 浏览器必须 **headed**（非 headless）：claude/chatgpt 反爬在 headless 下不渲染 `contenteditable` 输入（30s 超时）。所以"隐藏"针对的是那个不得不存在的 Chromium 窗口，不是 GUI 面板。
- Core 已暴露：`/api/control/start`、`/api/control/stop`、`/api/stream/status`(SSE)、`/api/health`、`/api/providers/:name/run|login`，均带 `CORS *`、无 CSP。

## 3. 两个拍板的设计决策
1. **off-screen 语义 = 浏览器窗口屏幕外启动，不是 GUI 面板**。`--window-position=-32000,-32000` + 真实 headed。GUI 面板本就该用户主动看/操作，没理由藏。
2. **Option A（renderer 直连 control 端点）**。理由：复用 Step 2 已验证的同一条 HTTP 链路，不新增基础设施；Option B（Electron main 进程自己管浏览器生命周期）会违反 `docs/p5-gui-architecture.md §8.1` 的"GUI 纯客户端、零碰 Core"边界，且制造两套 browser 生命周期管理并存。否决 B。

## 4. 本次最有价值的发现（Gap）
`openStatusStream`（SSE 处理器）只在**连接建立时**跑一次 `watchSession` 起 watcher。常见流程是 GUI 启动即连 SSE（此时浏览器还没起），之后才点「启」——于是**旧 SSE 连接在按启后不会重连 watcher** → 没有实时状态更新；且 Step 2 真机里那批 `watchSession newContext` 报错就是这个根因（watcher 在浏览器没起来时尝试起，失败刷 warn）。

**修复**：server 抽 `ensureWatchers()`，在三个触发点统一调用：① 新 SSE 连接 ② `control/start` 成功 ③（stop 后下次 start 触发）。`ensureWatchers()` 仅在 `isBrowserRunning` 时尝试、已存在跳过（去重）、失败静默（不再刷 warn）。**旧连接无需关窗重开即恢复。**

## 5. 实现改动（commit `1d940f3`，10 文件 +565/-41，已 push）
- `RuntimeHttpServer.ts`：`ensureWatchers()`；`control/start` 读 `body.offscreen` + 单实例守卫（已跑则跳过 `core.start`）+ 成功后 `ensureWatchers()+broadcastStatus()`；`control/stop` 先清 watcher map+liveStatus 再 `core.stop()` 再广播；初始快照 + `broadcastStatus` 均加顶层 `browserRunning`。
- `BrowserManager.ts`：`offscreen?` 选项 → launch 追加 `--window-position=-32000,-32000`（headless 仍 false）。
- `renderer.ts`：启/停按钮 + 屏幕外 toggle（localStorage，默认开）+ 状态机（`browserRunning` 快照为权威来源，覆盖"别处启/停"场景）；直 `fetch` control 端点；EventSource 既有逻辑零触碰；新增**操作日志**（`postControl` 记请求/响应原文）。
- `index.html`：控制区 + 「操作日志」区 + CSS。
- `main.ts`：`window-all-closed` 改为 `cleanup()+app.quit()`。

## 6. 真机反馈 → 修的 bug
- **Defect A（停止不了）**：`isBrowserRunning`/`close()` 只判断对象存在，不判断子进程真实存活 → 浏览器关了/崩了仍返 true → 停按钮和状态机卡死。改用 Playwright `browser.isConnected()` + close 后置空。
- **关窗终端 B 不退出**：`main.ts` 旧 `window-all-closed` 故意 no-op（Step 1 雏形）→ 关窗后 Electron 挂起。改 quit。
- **操作日志**：双侧加（server 端点 + GUI 区），便于核对操作正确性。
- **Option B 去闪烁**：`SessionWatcher.checkOnce()` 每 60s 每 provider 开页→查→关页，肉眼可见闪关。改为**常驻 page**（首次建、之后只 goto 复检），stop 时关 page+ctx（顺手堵 ctx 泄漏）。

## 7. 已知限制（已写进 plan §8，请重点评审）
**GUI 停止 与 并发中的 CLI run 之间没有互斥。** 单一共享 browser 实例下，若 GUI 点「停」的同时 CLI 正通过同一 Core 跑一次 `run`，浏览器会被中途关闭，那次 run 以不优雅方式失败（而非明确错误提示）。这不是假设性需求——CLI 现在真实在用（`fb4031e` 验证就是例子），是当前架构下真实存在、只是还没被踩到的风险。按"不为未验证需求预建"原则，本期**不**加锁/保护，记为已接受风险。

## 8. 验证（headed 真机，用户跑）
- 终端 A 日志：启/停 `browserRunning` 正确切换、单实例守卫生效、offscreen 日志出现。
- GUI 操作日志 与 终端 A 对账一致。
- 关窗 → 终端 B 退回提示符 ✅。
- 闪烁消除（B）。
- tsc 双配置干净；推送前审查（ls-files / check-ignore / 泄露扫描 / 远程 SHA 核对）全过。

## 9. 想请 Claude 重点看的点
1. **已知限制（§7）** 的处理是否得当——是接受，还是本期就该加互斥？
2. **`ensureWatchers()` 静默吞错** 是否合理（vs 记 warn 但降频）？
3. **Option B 在可见模式下的取舍**：关掉 offscreen 会变成 5 个常驻浏览器窗口（每 provider 一个）而非闪烁——可接受吗？还是应该让 watcher 探测页始终屏幕外、与用户 offscreen 开关解耦？
4. **`window-all-closed` 现在直接 quit** 是否破坏了"GUI 关了 CLI 还能连"的初衷（用户已明确推翻该初衷，确认要 quit）？

---

## 10. Claude 评审结论与采纳（2026-08-10 收口）

> 本节是把 Claude 的评审答复 + 用户拍板固化进文档，作为「评审记录 + 决策依据」可溯源（与 decisions-log 同类沉淀）。对应代码改动本地已落地、tsc 双配置通过，待用户 headed 真机验证后严谨审查 + push。

### 10.1 Claude 五点反馈
1. **停按钮加轻量二次确认**：停止浏览器会中断正在进行的 CLI run（§7 已知限制），把"中断"触发门槛从"kill/关终端"降成了随手一点「停」，应加确认闸，但保持低摩擦（不引入 Core 层 run 追踪）。
2. **`ensureWatchers()` 静默吞错需区分两种失败**：当前 `catch {}` 一刀切静默，会把"浏览器已运行却仍失败"的真实 bug 也吞掉；应区分「未启动常态（可静默）」vs「已运行仍失败（必 warn）」。
3. **watcher 探测页应始终屏幕外、与用户 offscreen 开关解耦**：以免探测页意外闪现到用户屏幕（最值得较真的一点）。
4. **`window-all-closed` 改 quit 无异议**：确认不破坏初衷（用户已推翻"GUI 关 CLI 仍连"）。
5. **组合风险（常驻 page 坏状态）**：Option B 常驻 page 可能因导航卡死 / crash / 被重定向进入坏状态而永久静默卡死状态面板，需自愈重建。

### 10.2 采纳 / 处理
| # | 处理 | 落点 |
|---|---|---|
| ① | **采纳** — 加 `window.confirm('停止浏览器可能会中断正在进行的 CLI 请求，确定要停止吗？')` 二次确认（纯 UI 层，不引入 Core run 追踪，守"不为未验证需求预建"） | `src/gui/renderer.ts` `stopBrowser()` |
| ② | **采纳** — 内层 `catch` 从 `catch {}` 改 `console.warn('[airuntime] watchSession ${name} 启动失败（浏览器已运行，疑似 session 文件损坏或探测逻辑异常）...')`；仅"未启动"走上层早返回静默，已运行仍失败须可见 | `src/server/RuntimeHttpServer.ts` `ensureWatchers()` |
| ③ | **维持现状，记为已知限制** — 见 10.3 技术约束与成本收益论证 | `docs/p5-step3-plan.md` §8 |
| ④ | **无异议** — Step 3 已改 `cleanup()+app.quit()`，不重复改 | `src/gui/main.ts`（已实现） |
| 组合风险 | **采纳** — 加连续失败计数（阈值 3 次）丢弃并重建常驻 page 实现自愈；顺带把 `ensurePage()` 移进 `try`，修掉 `newPage` 抛错漏到 `setInterval` 成未捕获 rejection 的隐患 | `src/session/SessionWatcher.ts` `checkOnce()` |

### 10.3 第③点为何不做（技术约束 + 成本收益）
- **技术约束真实**：`offscreen` 目前是 `BrowserManager.launch` 的**全局参数**（一个 browser 实例一次 launch 定生死，整个 browser 所有窗口共用）。要做到 per-context 级，需改 `newContext`/`newPage` 时按需指定（大概率还要引入 CDP 移动窗口这类新机制），属**实打实的架构调整**，会突破 `docs/p5-gui-architecture.md §8.1`「禁动 launch 逻辑」边界，必须单独立项、单独验证。
- **成本 > 收益**：该"瑕疵"**只在用户主动关掉 offscreen（想亲眼看浏览器活动）时才出现**，且出现时探测窗口本身是**闲置、不交互**的（仅 `goto` 复检 homepage），不构成正确性问题，也不构成"用户误操作"风险（与"手滑关闭常驻 page 破坏优化"那类真实风险不同——后者已被 ② 的自愈机制兜住）。为一个边缘场景下的轻微 UX 瑕疵做架构级重构，性价比不足，记为已知限制即可（与 §8「多显示器负坐标可能失效」同级处理）。

### 10.4 两份拍板（用户 2026-08-10）
- **第③点**：确认维持现状、不做 per-context offscreen 重构。
- **本文件入库**：确认 `docs/p5-step3-review-summary.md` 纳入本次提交 —— 它承担「评审记录 + 决策依据」功能，决策要能被溯源（查文档而非翻聊天记录），与 decisions-log 的「被推翻假设 / 已知局限」条目同性质，应同样入库。

### 10.5 当前状态
- 代码改动（①②③+组合风险，4 文件）：本地未提交，tsc 双配置 `--noEmit` 均 0 报错（TSC_OK）。
- 待用户 **headed 真机验证**（启/停/关窗/三态/操作日志/自愈）通过后，走严谨审查（ls-files / check-ignore / 仅扫已跟踪泄露 / ls-remote 核对 SHA），再 `git add` 4 源文件 + 本文件 + plan §8，commit + push。
