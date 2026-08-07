# P5 Step 2 在线状态区 — Headed 真机验证手册

> 本手册对应 commit 实现（尚未提交）：`src/gui/renderer.ts`（+116）、`src/gui/index.html`（+27）。
> `main.ts` / `preload.ts` 零改动（Step 2 走「渲染层直连 `EventSource`」Option B）。
> 本地已用 stub 把守卫 + 幂等逻辑真跑过 4 项全过；**Electron GUI / 真机 SSE 行为需你本机走一遍**。

---

## 0. 这份手册验证什么

Step 2 新增的「在线状态」区块：渲染层收到 `core:status`（`connected:true, port`）后，**自建 `EventSource`** 消费三态聚合 SSE（`GET /api/stream/status`），把各 provider 的三态（`未登录` / `在线` / `已过期`）渲染成色点列表，并在断连时弹「状态流重连中…」徽标。

覆盖项：
- 场景 A：复用已有 Core 起 GUI → 状态区正常渲染
- 场景 B：GUI 自己新拉起 Core 起 GUI → 状态区正常渲染
- 断连恢复：杀 serve → 弹重连徽标 → 重起 serve → 徽标消失
- 关窗重开：不出现孤儿 `EventSource` / 孤儿 serve
- 时序边界（原计划 §5 第 5 条）：无 `127.0.0.1:undefined` 建连、且**仅一个** `EventSource`
- localhost 不被代理 / CSP 拦（当前代码无 CSP，理论上不触发；若触发见 §10）

**不需要**：provider `storageState`（Step 2 不触发浏览器会话，代理对 `127.0.0.1` 的 SSE 也无影响）。

---

## 1. 重要提醒（沿用 Step 1，已踩过坑）

1. **清理坑（设计使然，必看）**：Electron 主进程 `window-all-closed` **不退出 app、不杀 Core**。所以**只点窗口右上角 X ≠ 清理**——app 仍驻留、serve 仍跑。正确清理方式：**在跑 `npm run electron` 的终端按 `Ctrl+C`**，或 `taskkill /F /IM electron.exe` + `taskkill /PID <serve的PID> /F`。否则下次跑必撞 `EADDRINUSE` 或留孤儿。
2. **每个 CMD 窗口先查端口**：起 serve 前先 `netstat -ano | findstr :8787`，有输出就 `taskkill /PID <那个PID> /F` 清掉（上次就撞过孤儿占端口）。
3. **全部用 CMD 窗口**（不是 PowerShell、不是 Git Bash）。命令里的 `cd /d`、`set`、`%PATH%`、反斜杠、`*.cmd` 都是 CMD 语法。

---

## 2. 打开两个 CMD 窗口并设环境

开**窗口 A** 和**窗口 B** 两个独立的 CMD（开始菜单搜 `cmd`）。**两个窗口都执行**下面三行：

```
cd /d d:\vscodeworkefile\workbuddy\ai-runtime
set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
set AIRUNTIME_PROXY=http://127.0.0.1:7897
```

（proxy 对本次 SSE 连接无影响，仅为环境一致；不想设也可省。）

**然后先查端口**（任一窗口）：

```
netstat -ano | findstr :8787
```

- 无输出 → 干净，继续。
- 有 `LISTENING <PID>` → `tasklist /fi "PID eq <PID>"` 确认是 `node.exe`/`tsx`，然后 `taskkill /PID <PID> /F`，再查一次确认空了。

---

## 3. 场景 A：复用已有 Core（先起 serve，再开 GUI）

### 窗口 A — 起 serve（常驻，别关）

```
node_modules\.bin\tsx.cmd src\cli\index.ts serve --port 8787
```

看到这行即成功（serve 常驻，保持运行）：

```
[airuntime] HTTP 服务已启动：http://127.0.0.1:8787
```

### 窗口 B — 起 GUI

```
npm run electron
```

（`preelectron` 钩子会自动跑 `tsc` 双 tsconfig 编译 + 搬 `index.html`，无需手动 build。）

**预期（1~2 秒内）**：

- 顶部：绿点 ● **「Core 已连接」** + 下方「端口 8787 · **复用已有 Core**」
- 「在线状态」区块（标题文字就是「在线状态」）出现 provider 行，每行 = 色点 + 名称 + 状态文字：
  - 绿点 + **「在线」**
  - 红点 + **「已过期」**
  - 灰点 + **「未登录」**
- 区块上方 `#stream-badge` **隐藏**（不显示「重连中」）

> 若 `data/sessions/` 下没有任何 session 文件，所有 provider 全显示灰点「未登录」——这是**正确**的，不是失败。想看到绿/红点，确保 `data/sessions/` 下至少有一个 `{provider}.json`（曾登录过）。

**→ 截图 A**（整窗口，含顶部 Core 状态 + 在线状态区）。

---

## 4. 场景 B：GUI 新拉起 Core

- 在**窗口 A** 按 `Ctrl+C` 关掉 serve（端口释放）。
- 在**窗口 B** 关掉当前 electron：按 `Ctrl+C`（若之前只点了窗口 X，app 还在，需 `taskkill /F /IM electron.exe`）。
- 窗口 B 重新：

```
npm run electron
```

**预期**：顶部绿点「Core 已连接」+ 下方「端口 8787 · **本 GUI 新拉起 Core**」（说明 GUI 自己 spawn 了 Core），「在线状态」区同样渲染。

**→ 截图 B**。

---

## 5. 断连恢复（Step 2 重点新增项）

保持 GUI 开着、serve 在跑（做完 §3 或 §4 后都行；若刚做完 §4，先在窗口 A 重起 serve）。

- 在**窗口 A** 按 `Ctrl+C` 杀 serve（模拟 Core 崩溃 / 断连）。
  - **预期（几秒内）**：「在线状态」区块**上方**出现黄色徽标 **「状态流重连中…」**（这就是 `#stream-badge`，class 变 `reconnecting`）。provider 列表保持在最后一次快照（不消失）。
- 在**窗口 A** 重新起 serve：

```
node_modules\.bin\tsx.cmd src\cli\index.ts serve --port 8787
```

  - **预期（数秒内）**：黄色徽标消失、状态恢复（浏览器原生 `EventSource` 自动重连 + `onmessage` 清徽标，无需手动）。

**→ 截图 C**（断连中等「状态流重连中…」徽标那刻）。

---

## 6. 关窗重开（生命周期，防孤儿）

- 点窗口 X 关闭（记住：app 不退出）。
- 窗口 B 重新 `npm run electron`。
  - **预期**：窗口重现、状态区正常；旧 `EventSource` 随旧渲染层销毁，**无孤儿**。
- 查孤儿：在任一窗口

```
netstat -ano | findstr :8787
tasklist | findstr electron
```

  - 场景 A（serve 在跑）：8787 只有当前 serve；`electron` 只有当前一个实例。
  - 场景 B（serve 不在）：8787 应**无输出**；`electron` 只有当前一个实例。

---

## 7. 时序边界（DevTools 实测，原计划 §5 第 5 条）

- 在 GUI 窗口内**右键 → 检查**（打开 DevTools）。切到 **Network** 面板。
- 看 Network 里应有一条请求 `http://127.0.0.1:8787/api/stream/status`（类型 `eventstream` / 持续 pending 不结束，因为 SSE 是长连接）。确认两点：
  1. **URL 端口是 `8787`，不是 `undefined`** → 验证时序守卫（缺 `port` 绝不开连，杜绝 `127.0.0.1:undefined`）。
  2. **该请求只有一条** → 验证幂等（`pushStatus` 的 `did-finish-load` 双发不会开两个 `EventSource` 孤儿）。
- 说明：本实现渲染层**加载即 `api.pingCore()` 主动拉**，且主进程有 `did-finish-load` 兜底重发，已双保险；DevTools 看到「仅一条、端口正确」即证明无缺陷。

**→ 截图 D**（Network 面板，圈出那条 `/api/stream/status` 请求，确认端口正确、仅一条）。

---

## 8. 收尾清理（重点，别只点 X）

- 关掉窗口 B 的 electron：在窗口 B 按 `Ctrl+C`（若之前只点 X，需 `taskkill /F /IM electron.exe`）。
- 关掉窗口 A 的 serve：按 `Ctrl+C`。
- 确认无残留：

```
netstat -ano | findstr :8787
tasklist | findstr electron
```

  两者都应**无输出**。

（若仍有 `node.exe` 残留且你确认没有别的 node 在跑，可 `taskkill /F /IM node.exe` 清掉。）

---

## 9. 需贴回的输出（我据此审查 + 提交）

| # | 内容 | 预期 |
|---|------|------|
| 截图 A | 场景 A 窗口：顶部「复用已有 Core」+ 在线状态区三态色点 | 绿/红/灰点齐全，无重连徽标 |
| 截图 B | 场景 B 窗口：顶部「本 GUI 新拉起 Core」+ 状态区 | 同上，仅顶部文案不同 |
| 截图 C | 断连中等「状态流重连中…」黄色徽标 | 徽标出现；重起 serve 后消失 |
| 截图 D | DevTools Network：仅一条 `/api/stream/status`、端口 8787 | 无 `undefined`、仅一条 |
| 收尾 | `netstat` / `tasklist` 无输出 | 无孤儿 |

五样凑齐 → 我按 review-first 做严谨审查（ls-files / status / check-ignore / 仅扫已跟踪 / ls-remote 核对 SHA）并 commit + push。期间代码不动。

---

## 10. 排障表

| 现象 | 原因 / 处理 |
|------|------|
| 窗口卡「正在连接 Core 服务…」 | serve 没起或端口被占。先 `netstat -ano \| findstr :8787` 查，清占用、重起 serve（§3 窗口 A）。 |
| 在线状态区**完全空白**、没有任何 provider 行 | 若顶部已显示「Core 已连接」，检查 serve 真在跑；并打开 DevTools **Console** 看有无红字报错，贴回我。 |
| 在线状态区只有灰点「未登录」、看不到绿/红 | 正常——`data/sessions/` 下无 session 文件。想看绿/红点需至少有 1 个 `{provider}.json`。 |
| 黄色「状态流重连中…」一直不消失 | serve 真没起来或 8787 被占，重起 serve（§5）。 |
| EventSource 报 `Refused to connect` / CSP 违规（Console 红字） | 当前代码**无 CSP**，理论上不触发。若真出现，说明日后加了 CSP 且未放行 `connect-src http://127.0.0.1:8787`，走 Option A（main 代理转发），并告诉我。 |
| EventSource 连接超时/失败但**不是** CSP | 罕见：系统代理拦截了 `127.0.0.1`。同样触发 Option A 兜底，贴回我处理。 |
| Network 里出现**两条** `/api/stream/status` | 幂等失效，不该发生。贴 DevTools 截图 + Console 报错给我。 |

---

*本手册由 Senior Developer 编写，对应 P5 Step 2 实现（preload CJS + IPC 竞态已在 Step 1 收口；Step 2 仅改 `renderer.ts` + `index.html`）。验证主体 =「三态契约在流式 IPC 转发链路里是否被破坏」，与 P6 验证的后端去重/三态流转（验证主体 = 后端行为）不同，二者不可归并。*
