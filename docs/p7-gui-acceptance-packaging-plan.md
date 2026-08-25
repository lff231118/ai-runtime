# P7 — GUI 真机验收 + Electron 打包收口 预备计划

> 状态：**预备计划，待评审**。本文基于「读代码摸现状」实证，列方案与风险，**未动实现代码**。
> 关联：`p5-gui-architecture.md`（GUI/Core 架构契约）、`decisions-log.md` §5（进程模型）、`ai-runtime-v2-plan.md` §5.6（P5/P6 定义）。
> 纪律：`ai-runtime` 每个 Step 都「先 plan 读代码 → 实现 → tsc+harness → 真机验收 → 严格审查提交」。本计划是 P7 的 Step 0。

---

## 1. 目标与非目标

### 目标
- **P7a — GUI 真机验收**：把当前「写了但没真机点过」的 Electron 控制面板，在真机 headed 环境下逐项点一遍，确认四类交互（启停 / 登录 / 在线状态 / 设置）经 HTTP 端点真实可用。填补 P(-1)~P6 闭环里**唯一没走真机验收的主线**。
- **P7b — Electron 打包收口**：引入 `electron-builder` 配置，让 GUI 能产出可分发包（Windows `.exe` / macOS `.app`），并修正两处打包前必修的配置错误（`package.json.main` 指向、`main.ts` 用 `tsx.cmd` spawn 已编译产物）。

### 非目标（本期不做）
- 跨平台常驻服务（Windows 服务 / launchd / systemd）——decisions-log §5 明确「未验证需求、暂不做」。
- GUI 内「隐藏式浏览器窗口」UX 改造（§7.1 开放项，留待单独讨论，不夹带）。
- gemini 翻 primary 风控攻坚（decisions-log §1 已定「暂跳过，不阻塞项目」）。
- `run` 接口的 job-id / 进度 SSE / 取消（§4 已定「不做」）。

---

## 2. 现状盘点（代码实证，非进度表）

### 2.1 GUI 链路已落地、且逻辑完整
- 主进程 `src/gui/main.ts`：GUI 启动先 `fetch /api/health`（:33）→ 200 复用已跑 Core，否则 `spawn` 子进程 `airuntime serve --port 8787`（:56），并把 `{connected, reused, port}` 经 IPC 推给渲染层（:123）。
- 渲染层 `src/gui/renderer.ts`（516 行）：启停控制（:293 `startBrowser`/`stopBrowser`）、登录触发+强制保存（:277/:283）、在线状态 SSE 消费（:144 `openStream`）、设置面板 GET/PUT/重启（:374/:407/:461）全实现，且带端口守卫（:226 缺 port 不调）、SSE 幂等开关（:145）、busy 状态机（:186）等稳健处理。**但全程只过 tsc，未真机点过。**
- 通信：渲染层用 `currentPort`（来自主进程推送的 8787）直连 `http://127.0.0.1:${port}/api/...`（CORS `*` 已开，见 `RuntimeHttpServer.ts:327/337`），不经 IPC 转发——符合 §3「GUI 是 HTTP 客户端」。
- 构建链路：`tsconfig.json`（`include: src/**/*.ts`）编出 `dist/gui/{main,renderer}.js`；`tsconfig.preload.json` 编出 `dist/gui/preload.js`；`scripts/copy-gui-assets.js` 把 `src/gui/index.html` 复制到 `dist/gui/index.html`（已确认正确）。故 `npm run preelectron`（build + copy）后 `npm run electron` 本地能起窗口。

### 2.2 三个打包/真机真实坑（P7 必修）
| # | 位置 | 问题 | 本地影响 | 打包影响 |
|---|---|---|---|---|
| **坑 1** | `main.ts:23-24,56` | `SERVE_BIN=node_modules/.bin/tsx.cmd`，spawn `tsx dist/cli/index.js serve`——用 **tsx 跑已编译的 .js** | 本地 OK（devDeps 有 `tsx`） | **致命**：打包后 `tsx.cmd` 不在 PATH/asar 内；且 asar 内 .js 不能被外部进程直接 `node` 跑 → Core 起不来，GUI 永「未连通」 |
| **坑 2** | `package.json:6` | `main: dist/core/RuntimeCore.js`（Core），非 GUI 入口 | 本地无影响（`npm run electron` 脚本显式指 `dist/gui/main.js`） | **致命**：electron-builder 读 `main` 当主进程入口 → 启动 Core 而非 GUI，整个 app 错 |
| **坑 3** | CI 范围 | GUI 真机验收需 headed Electron + Chromium + 真实 provider 登录态 | — | CI 无显示器/登录态，**跑不了真机部分** |

### 2.3 验收/打包前提已具备
- 无 Electron 打包配置（无 `electron-builder`/`forge`/`workflows`）→ P7b 从零引入。
- `package.json` 已有 `electron@^43.3.0` devDep、`scripts.electron` 指向 `dist/gui/main.js`、`preelectron` 链路完整。

---

## 3. P7a — GUI 真机验收清单

真机 headed 逐项点（对应 P5 Step 1-5 的 GUI 面；harness 替不了的部分）。本地 `npm run preelectron && npm run electron` 起窗口后，在真机逐项核对：

| # | 验收项 | 期望 | 对应代码 |
|---|---|---|---|
| G1 | 窗口起来后 Core 连通 | 绿点「Core 已连接 · 端口 8787 · 本 GUI 新拉起 Core」，且真有 Chromium 子进程 | `main.ts:113` connectOrSpawnCore |
| G2 | 复用场景 | 若先 `airuntime serve` 起了 Core，再开 GUI → 显示「复用已有 Core」 | `main.ts:52` |
| G3 | 启/停浏览器 | 点「启动」→ 真弹 headed Chromium 窗口；「停止」→ 关窗（二次确认闸生效） | `renderer.ts:293/:305` |
| G4 | 启停状态同步 | 浏览器运行中「启」禁用、「停」可点；且 CLI 另起 run 后 GUI 按钮态经 SSE 跟随后续变化 | `renderer.ts:186 renderControls` + SSE `browserRunning` |
| G5 | 在线状态三态 | 未登录 provider 灰「未登录」；真登录后轮询翻绿「在线」；session 失效翻红「已过期」 | `renderer.ts:101 renderProviders` + `RuntimeHttpServer.aggregateStatus` |
| G6 | 登录流程 | 点「登录」弹浏览器手动登；点「我已登完·保存」→ 校验通过写盘、按钮翻「已登录」 | `renderer.ts:277/:283` + `RuntimeCore.confirmLogin` |
| G7 | 设置面板填充 | 连通后自动 GET `/api/settings`，proxy/debug 输入框 + source 徽标 + 每 provider captureMode 下拉正确填充 | `renderer.ts:374 loadSettings` |
| G8 | captureMode 保存即时生效 | 改某 provider captureMode 保存 → 提示「立即生效」，无需重启；source 徽标刷新 | `renderer.ts:407/:446` |
| G9 | proxy 保存诚实重启 | 改 proxy 保存 → 提示「需重启浏览器生效」、重启按钮启用；点重启 → 浏览器用新代理重启、pending 清空 | `renderer.ts:461 restartBrowser` + `RuntimeCore.applyProxyAndRelaunch` |
| G10 | 日志流 | 操作日志区实时显示 POST/响应原文；SSE 状态流重连徽标正常 | `renderer.ts:215 logOp` + `RuntimeHttpServer.broadcastLog` |
| G11 | 关窗清理 | 关 GUI 窗口 → Core 子进程一并退出（无孤儿）；复用场景（G2）下外部 Core 不受影响 | `main.ts:144 cleanup` |

> 注：G1-G11 中，G3/G6 的真机登录、G9 的真实代理重启依赖真机环境（headed + 代理 + 登录态），归**人工 headed 验收**，harness 不替。其余可辅以一个**轻量 GUI 冒烟 harness**（见 §6）。

---

## 4. P7b — 打包方案

### 4.1 引入 electron-builder
- 加 devDependency `electron-builder`，新增 `electron-builder.yml`（或并入 `package.json.build`）。
- 关键配置：
  - `main: dist/gui/main.js`（修坑 2，见 §4.3；**已落地**）。
  - `files` 纳入 `dist/**`、`package.json`、`node_modules`（playwright/commander 等）。
  - **`asar: false`**（修坑 1 配合项，见 §4.2；**已落地**）。GUI 主进程 spawn 独立 node 跑 `dist/cli/index.js` 起 Core，子进程需直读 `node_modules/playwright` 等；关 asar 让文件留在真实文件系统，省去脆弱的 `asarUnpack` 逐项枚举。对开发/内部工具完全可接受。若日后要重开 asar，必须 `asarUnpack: ["dist/cli/**","dist/core/**","dist/server/**","dist/providers/**","node_modules/playwright*","node_modules/commander"]`，否则子进程 node 启动即失败。
  - `directories.output: release/`。

### 4.2 修坑 1：spawn 用 node 跑编译产物（保持子进程模型，不碰 §5 架构）
- **修法 B（最小架构变动，已落地 + 实证通过）**：`main.ts` 不再用 `tsx.cmd`，改为 spawn 独立 node 跑编译产物：
  - `SERVE_ENTRY = dist/cli/index.js`（已是编译产物，无需 tsx）。
  - `SERVE_BIN` 分级解析（`resolveNodeBin()`）：① 显式 `AIRUNTIME_NODE_BIN` 覆盖；② 随包 `asarUnpack` 的 `dist/node-bin/node[.exe]`（构建期复制 → 自包含，不依赖用户机 PATH）；③ 退回系统 PATH 的 `node`。
  - 实证：本地 harness `src/debug/verify-p7b-spawn-node.ts` 用真实 node spawn `dist/cli/index.js serve --port 8771`，`/api/health` 200 就绪（PASS，EXIT=0）——确认「独立 node 能跑编译产物当 server」成立。
  - 因采用 `asar:false`（见 §4.1），`dist/cli/index.js` 及其依赖（含 `node_modules/playwright`）都在真实文件系统，外部 node 可直接读取，无需解包路径技巧。
- **Fallback 修法 C（若 B 在真机踩 asar/node 路径坑）**：GUI 主进程**直接 import `RuntimeCore` + `RuntimeHttpServer`** 在自身进程内 `listen()`，放弃 spawn 子进程。注意：此修法动 decisions-log §5「Core 独立进程」字面决策，须记 decisions-log 修订 + 重新评审（§5 的隔离精神「renderer 崩不影响 Core」在 C 下仍满足，因为 renderer 是独立渲染进程；但「main 进程崩 → Core 也崩」确实丢失，需明示权衡）。**C 仅作 B 失败时的升级路径，不默认采用**，避免夹带架构重构（违背 `p5-gui-architecture.md` §8.1 收窄精神）。
- **实证门槛已跨过**：上述 harness 即「先拿真实数据再动手」的落地——确认 node 能起 Core 后才定 `asar:false`/打包细节，未提前假设路径通。

#### 4.2.1 验证边界声明（2026-08-25 补 · 回应「PATH 无关性」质询）
- 为区分「spawn+node 机制可行」与「当前开发环境下可行」两句话，新增 harness `src/debug/verify-p7b-node-resolution.ts`，直接 import 真实 `resolveNodeBin()` 跑三场景（报告落 `data/debug/p7b-node-resolution-report.json`，gitignored）：
  - **场景 A（默认 dev 环境，PATH 含 node）**：`resolveNodeBin()` → `node`，spawn 成功，`/api/health` 200 → **PASS**。结论：机制在「node 可解析」时可行；当前开发环境可行。
  - **场景 B（PATH 清空且无 `AIRUNTIME_NODE_BIN`，模拟用户机无 node）**：`resolveNodeBin()` → 裸 `node`，spawn **ENOENT 失败** → **CONFIRMED_RISK**（行为符合预期）。
  - **场景 C（显式 `AIRUNTIME_NODE_BIN` → 可用 node）**：`resolveNodeBin()` 返回该绝对路径，spawn 成功 → **PASS**。结论：PATH 无关的逃逸通道（覆盖变量）已验证可用。
- **诚实边界（切勿在 P7b 收口时默认当成「打包后已验证」）**：
  - ✅ 已验证：`spawn + node` 机制本身可行（node 可解析即可，A/C 双场景 PASS）；当前开发环境下可行（A）。
  - ⚠️ **未验证 / 已知风险**：当前 `electron-builder.yml` **未内嵌 node 二进制**（level ② `dist/node-bin/node` 不存在，`bundledNodeExists=false`）。即**打包后典型用户机若没有 node 且未在 PATH，P7b 运行时 spawn 会失败**（场景 B 已实测 ENOENT 证明该路径会断）。
  - ⏳ **未决决策（非本次 / 阶段 A 前范围）**：是否随包内嵌 node 二进制（level ②，需在 `electron-builder.yml` 投递 `dist/node-bin/node` 并处理 asar）以实现 PATH 无关；或改要求用户机预装 node。该决策留给 P7b 后续，不在「阶段 A 打包冒烟」前解决。

### 4.3 修坑 2：`package.json.main`（已落地）
- `main: "dist/core/RuntimeCore.js"` → `main: "dist/gui/main.js"`。本地 `npm run electron` 不受影响（脚本显式指路径）。

### 4.4 打包冒烟验证（本地即可，无需真机登录态）
- `npm run preelectron && npx electron-builder --win`（或 `--dir` 出未打包目录先冒烟）→ 启动产出的 `.exe`：
  - 窗口起、Core 子进程起（`asarUnpack` 路径正确）、点「启动」弹 headed 浏览器、设面板可填。
  - 此冒烟覆盖 G1/G2/G3/G7/G10 中「不依赖真机登录态」的部分；G6/G9 真机登录仍人工。

---

## 5. 风险表

| # | 风险 | 影响 | 应对 |
|---|---|---|---|
| R1 | 坑 1 tsx→node/asarUnpack 路径坑 | 打包后 Core 起不来，GUI 废 | 先本地验 `spawn node`；asarUnpack CLI/Core；B 失败升 C（记 decisions-log） |
| R2 | 坑 2 main 字段错 | 打包 app 启动错进程 | 改 `dist/gui/main.js`（§4.3） |
| R3 | asar 内 CLI 产物执行限制 | node 跑 asar 内 .js 失败 | asarUnpack 解包到 unpacked 目录，SERVE_ENTRY 指向解包路径 |
| R4 | playwright 体积/二进制打包 | 包体大或 Chromium 缺失 | electron-builder 随 `node_modules/playwright` 打包；首次 `playwright install chromium` 仍依赖用户机/安装脚本 |
| R5 | CI 不能替 GUI 真机验收 | G3/G6/G9 漏验 | CI 只做「构建门禁 + tsc + 非 GUI 的 Core/HTTP harness」；GUI 真机归人工（同 P5 节奏 T4/T6 headed） |
| R6 | 修法 C 动 §5 架构决策 | 引入未评审变更 | C 仅作 fallback；启用须先记 decisions-log 修订 + 评审，不夹带进 P7b 提交 |
| R7 | 文档滞后（纪律 B） | README/plan 状态表又过期 | 本 plan 落地同期更新 README 阶段表（P7 行）+ `decisions-log` 若走 C 则补 §5 修订 |

---

## 6. 验证步骤

### 自动（可 CI / 本地）
1. **tsc 双配置**：`tsc -p tsconfig.json && tsc -p tsconfig.preload.json` exit=0（含 GUI 改动）。
2. **轻量 GUI 冒烟 harness（新增 `src/debug/verify-p7-gui.ts`）**：自管 Core（port 8799）+ 模拟主进程 spawn 逻辑（或直连 HTTP），断言：health 200、GET `/api/settings` 结构、`control/start`→`browserRunning`、PUT settings 热生效/重启路径（复用 Step 5 harness 断言）。**不验渲染层 DOM**（DOM 需真机），只验「GUI 背后那层 HTTP 契约在打包改动后仍稳」。
3. **构建门禁**：`npm run preelectron` 成功产出 `dist/gui/{main,renderer,preload}.js` + `index.html`；`electron-builder --dir` 产出未打包 app 且 `main` 入口正确。

### 真机（人工 headed，你机器）
4. **P7a 逐项点 G1-G11**（§3 表），尤其 G3/G6/G9 真机登录 + 代理重启。
5. **P7b 打包冒烟**：启动 `electron-builder` 产出的 `.exe`，确认 G1/G2/G3/G7/G10 在真实打包态下通过。

---

## 7. 实施顺序（分阶段，先验收后打包）

1. **Phase 1 — P7a 真机验收**：本地 `npm run preelectron && npm run electron`，按 G1-G11 真机点；发现问题记进 §8 已知限制或单独立项，**不修即交**（验收先行，摸清 GUI 真实行为）。
2. **Phase 2 — 坑 2 快修**：`package.json.main` → `dist/gui/main.js`（零风险配置改，可并入 Phase 3 提交）。
3. **Phase 3 — P7b 打包**：加 electron-builder + asarUnpack + 修坑 1（spawn node）；本地 `electron-builder --dir` 冒烟；真机启 `.exe` 验 G1/G2/G3/G7/G10。
4. **Phase 4 — 文档收口（纪律 B）**：README 阶段表加 P7 行（验收 + 打包）；若走修法 C 则 decisions-log §5 补修订；更新 `decisions-log` 已知限制。
5. **Phase 5 — 提交**：单 commit（或按计划纪律拆 P7a/P7b 两个），走严格 5 门审查（ls-files / status / check-ignore / 泄漏扫描仅跟踪文件 / ls-remote）后 push origin master。

> 提交纪律：任何实现改动**先过目 diff + 验证结果**，等你确认再提交；纯文档/配置零逻辑改动可直接提交（你既定例外）。

---

## 8. 已知限制（落地时回填）

- GUI 真机验收发现的真实 GUI bug（若有）在此列，按下不表——Phase 1 验收后回填。
- 修法 C 仅在 B 失败时使用，启用须先评审（R6）。
- gemini 仍 shadow（decisions-log §1）；GUI 翻 primary 的二次确认 + 风控提示已在 `renderer.ts:417` / `RuntimeCore.run` 429 提示就位，真机偶发触发。
- CI 不覆盖 GUI 真机部分（R5），依赖人工 headed 验收，同 P5 节奏。
