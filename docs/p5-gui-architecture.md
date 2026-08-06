# P5 GUI 状态面板 — 架构设计草案（v1）

> 状态：**讨论收敛，待评审**。本文定义 P5（GUI 渲染层）与其强依赖的 P6（常驻服务契约）的接口形态。
> 关联：`ai-runtime-v2-plan.md`（主方案，P5/P6 定义）、`decisions-log.md` §5（进程模型决策）。
> 设计决策依据见 `decisions-log.md`（含被推翻假设、已知局限、方法论纪律）。

---

## 0. 为什么要一起设计 P5 与 P6

`ai-runtime-v2-plan.md` 把 P5（GUI）排在 P6（常驻服务）之前，但二者**强耦合、且 P6 是 P5 的前置**：P5 的核心卖点"启停 Runtime 常驻服务"要求存在一个可被启停的真实服务。

代码真相（`src/core/RuntimeCore.ts` + `src/cli/index.ts`）：`RuntimeCore` 类本身已是"服务形状"——`start()/stop()` 管一个共享 `this.browser`，`run()` 在该共享 browser 上开 context；但 CLI 每个命令都 `new RuntimeCore()` → `start` → `stop`，即 Core 生命周期 = CLI 进程生命周期，**跑完即焚**，没有真正的常驻实例。

因此 P5 不能孤立做。本设计把 P6 的服务契约一并定义，**实施顺序：先落地 Core HTTP 服务骨架（P6 内核），再覆 GUI 渲染层（P5）**。

---

## 1. 目标与非目标

目标（plan §5.6 / §2.3 锁定）：
- Provider **登录管理**（触发 / 重登）
- **在线状态**（各 provider 是否登录有效）
- **日志流**查看
- **设置**（代理、各 provider captureMode 等）
- **启停控制**（启 / 停常驻 browser）

非目标（plan 明文）：
- **不做对话可视化**
- **不做手动调用入口**（GUI 永不触发 execution；调用归 CLI，见 §4）

附带价值：CLI 通过常驻 Core 避免每次冷启动浏览器（plan §2.2 进程管理目标）。

---

## 2. 进程模型

- **Core = 独立 Node 进程**，持有共享 `BrowserManager` + 各 Provider 会话。
- **GUI（Electron）与 CLI 是对等客户端**，都只通过 HTTP/SSE 访问 Core。
- **拉起方式 (c) 混合**（decisions-log §5）：
  - 默认：GUI 启动 spawn Core 为子进程（最简单可用）；
  - 留 `airuntime serve` 独立常驻口子；
  - CLI 优先连常驻 Core，连不上降级冷启动（= 当前行为，零风险）。
- **崩溃隔离**：GUI（Electron 渲染层，相对易崩）崩了不影响 Core 持有的登录态与进行中执行——这是选独立进程而非寄宿 Electron 的主因。

---

## 3. 通信选型

- `localhost HTTP REST + SSE`，**非 Electron 原生 `ipcMain`**（Core 是独立 Node 进程，不在 Electron 内部）。
- 好处：GUI / CLI 复用同一套 HTTP 客户端；`curl` 可直接调试；为单机应用首选方案。

---

## 4. Core 常驻服务 API 表面（契约）

### REST
```
GET  /api/health                  → { ok, version, browserRunning }
GET  /api/providers               → [{ name, online, lastChecked }]   // 来自 SessionWatcher
POST /api/providers/:name/login   → 在常驻 browser 开 headed context 触发登录
POST /api/control/start           → 启常驻 browser（GUI「启」/ airuntime serve）
POST /api/control/stop            → 关常驻 browser（GUI「停」）
GET  /api/settings                → 代理、各 provider captureMode 等
PUT  /api/settings                → 更新设置
POST /api/providers/:name/run     → **CLI 专用**（见下）
```

### SSE（流）
```
GET /api/stream/status   → 推送各 provider 在线状态变化（SessionWatcher.onChange）
GET /api/stream/logs     → 推送 Core 日志行
```

### `run` 接口的精确语义（关键澄清）
- **调用方只有 CLI，不是 GUI**（plan §2.1「GUI 管理 / CLI 调用」+ §2.3「不做手动调用入口」）。
- 请求体：`{ prompt, headed? }`；响应：`{ markdown }`。**阻塞式**——POST 发出、等执行完返回 markdown，与今日 CLI 行为一致。
- 执行体 = `RuntimeCore.run()`，在常驻 browser 上跑；**连不上 Core 时 CLI 降级为本地临时实例调用同一方法**（唯一区别是"本地临时实例" vs "远程常驻实例"，底层代码路径相同，无重复实现）。
- **不做 job-id / progress SSE / cancel**：GUI 不触发 run → 需求方只剩 CLI，而 CLI 当前阻塞等结果，无人提"取消正在跑的 execution"。为未验证的 GUI 式进度条+取消按钮先建基础设施 = 与 (b) 跨平台常驻同类坑，本期不做。

---

## 5. 安全

- 绑定 `127.0.0.1:<port>`，单机单用户，**暂不鉴权**。
- ⚠️ 风险提示：本机其他进程理论上可打到这些接口（含 `/run`、`/login`）。当前风险极低；**若未来支持远程访问，须重新评估鉴权**。

---

## 6. `login()` 一致性修复

当前 `cli/index.ts` 的 `login()` 自开一个独立 `BrowserManager`（与常驻 `this.browser` 不对齐）。常驻模型下改为：复用常驻 `this.browser` 开 headed context 触发登录，使登录态与常驻会话的 browser 实例一致。（低风险、改动清楚，顺手并掉。）

---

## 7. GUI 渲染层

- **框架**：Preact 或 vanilla TS + 轻量响应式 store（React 全家桶对"登录管理 + 状态 + 日志 + 设置"这个规模是 overkill，且 Electron 包体积不划算）。FluxUI 是 Laravel 生态、用不上。
- **面板布局**（四区 + 启停）：
  - 启停控制（start/stop 常驻 browser，反映 `/api/health.browserRunning`）
  - 登录管理（每个 provider 的「登录 / 重登」按钮 → `POST /login`）
  - 在线状态（订阅 `/api/stream/status` + 启动时拉 `/api/providers`）
  - 日志（订阅 `/api/stream/logs`）
  - 设置（GET/PUT `/api/settings`：代理、captureMode）
- **状态来源**：启动时拉 `health / providers / settings` + 订阅两条 SSE；无轮询或极轻量轮询兜底。

### 7.1 窗口关系澄清（重要，2026-08-06 对齐）

GUI 控制面板窗口 与 provider 浏览器窗口 **是两件独立的事**，GUI 不会把浏览器窗口「收编」进自己的界面里静默跑：

- **GUI 控制面板窗口**（Electron + Preact）：只是控制台（登录管理 / 在线状态 / 日志 / 设置 / 启停），不渲染任何 AI 站点页面。
- **provider 浏览器窗口**（Playwright/Chromium 驱动 claude.ai / deepseek 等）：真正干活的窗口，独立于 GUI 面板，由 `control/start` 端点调 `core.start({headless:false})` 拉起。

**为什么这个窗口消不掉（硬约束）**：来自 claude CP1252 那轮实证——claude.ai 在 headless 下不渲染输入框（`div[contenteditable="true"]`），`waitForSelector` 必然 30s 超时。驱动 claude 的浏览器**必须是 headed 可见的**。因架构是「一个共享 headed 浏览器服务所有 provider」（为 claude 起见统一 headed），claude 在范围内则该窗口必然可见。

**GUI 改变的只是「何时弹窗」**：现在（纯 CLI）靠手动 `serve` + `curl control/start` 弹窗；P5 完成后 GUI 面板多一个「启 / 停」按钮，点「启」= 调 `control/start` 弹窗口，点「停」= `control/stop` 关掉。符合「弹窗须明确触发、非隐式副作用」纪律（与 `serve` 不自动起 browser 决议一致）。

**未来 UX 方向（开放项，待 P5 实施时再解，见 §9）**：当前可见窗口对使用感受有侵入性，理想形态是「隐藏式不可见静默运行、约束在 GUI 内」。但因 claude 必须 headed，完全静默在范围内做不到；候选方案（P5 之后单独讨论 / 验证 / 提交，不夹带）：
- 仅 claude 用 headed、deepseek/qwen 用 headless（需打破当前统一 headed 架构）；
- headed 窗口最小化 / 挂虚拟桌面（仍可见但低侵入）；
- 探索 GUI 进程内寄宿 browser（与「Core 独立进程」决策冲突，需重新评估）。
**结论**：本问题留到真正实施 P5 时再定方案，当前架构以「GUI 按钮显式控制可见窗口」为准。

---

## 8. 实施顺序建议

1. **P6 内核**：`RuntimeCore` 暴露 HTTP 服务（REST + SSE），抽出可被 CLI 直连 / 远程共用的方法；`login()` 复用常驻 browser。
2. **CLI 改造**：`run` 优先打 `/api/providers/:name/run`，连不上降级冷启动（保持现有行为）。
3. **P5 渲染层**：Electron 窗口 + Preact/vanilla 面板，订阅 SSE + 调 login/control/settings。

---

## 8.1 P6 实施边界约束（强约束，2026-08-06 对齐）

**本步只给 `RuntimeCore` 包一层薄的 HTTP 服务**，不碰核心逻辑：

- **做什么**：引入最小 HTTP 服务（Express/Fastify 之类），把 §4 定义的 REST + SSE 端点挂上；端点内部**直接调用现有 `RuntimeCore` 方法**（`start/stop/run/login/watchSession`）。
- **不做什么**：**禁止顺手重构 `RuntimeCore` 内部**——不要改成事件驱动、不要拆分/重命名核心方法、不要动 `BrowserManager` 生命周期管理。核心逻辑保持现状。
- **为什么收窄**：P6 这一步的目标只是"让 Core 可被 HTTP 访问 + 启停"，`RuntimeCore` 本身已是服务形状，增量仅在外层包装。把核心重构夹在包装 PR 里会放大改动面、模糊验证范围，违背"改动范围 = 验证范围"的提交纪律。
- **若发现内核硬伤**：先停下，记进 `decisions-log.md` 单独立项，不要带进 HTTP 包装提交。

---

## 9. 开放项 / 后续

- ~~端口选择与会话级 port 配置~~ **已拍板（2026-08-06）：固定 `127.0.0.1:8787` + 单实例复用；重复起 `serve` 遇 `EADDRINUSE` 直接报错退出不静默复用。详见 `decisions-log.md` §8。**
- ~~`SessionWatcher` 现有能力盘点~~ **已盘点 + 已拍板（2026-08-06）：`onChange` 已存在且已接进 status SSE；存在三缺口（无初始快照 / `online` 语义两态 / 每连接起 context），先发 P6 契约小 PR 补，再搭 GUI。详见 `decisions-log.md` §9。**
- 自启 / 崩溃重启：仅在 (b) 路线需要，本期不做。
- 远程访问鉴权：仅当 (c) 升级为 (b) 或开放远程时评估。
- **provider 浏览器窗口「隐藏式不可见静默运行、约束在 GUI 内」**（高优 UX 项，待 P5 实施时解，见 §7.1）：当前为 claude 起见统一 headed → 窗口必然可见、对使用感受有侵入性。完全静默在 claude 范围内做不到（headless 不渲染输入框）；候选为「仅 claude headed / 其余 headless」「窗口最小化挂虚拟桌面」「GUI 内寄宿 browser（与独立进程决策冲突）」。该问题留到真正做 P5 时再定方案，不夹带进 P6/CLI 改造。
