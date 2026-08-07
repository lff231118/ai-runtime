# P5 Step 1 — Headed 真机验证手册（GUI 最小闭环）

> 目的：在**带显示器的真机**上验证 Electron GUI 能正确「连/起 Core」并在窗口渲染连通状态。
> 覆盖范围：P5 Step 1 最小闭环（Electron 窗口 + spawn/复用 Core + 连 `/api/health`）。
> 不在本手册范围：headed 浏览器拉起 provider 会话（由 `control/start` 触发，属后续 Step，Step 1 不验证）。
>
> 状态：本地确定性验证已全过（见 §3）。本手册为你 headed 真机验证的**完整、严谨步骤**。

---

## 1. 前置条件

| 项目 | 要求 |
| --- | --- |
| 机器 | **必须有显示器**（headed 模式）。无头沙箱跑不了 GUI + 需真实交互。 |
| Shell | **Windows CMD**（本手册命令均为 CMD 语法）。不要用 Git Bash/PowerShell 直接贴。 |
| Node | 托管 22.22.2：`C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2` |
| 依赖 | 已 `npm install`（含 `electron@^43.3.0` 及 Electron 运行时二进制） |
| 代理 | **Step 1 不需要**（无外部调用，只连本地 127.0.0.1:8787）。但建议照常设置，与你其它 harness 一致、无害。 |

### 1.1 首次在 headed 机器准备依赖（若未装 electron）
打开 **CMD**，逐条执行（这些是**非交互**命令，可整段粘贴）：

```
cd /d d:\vscodeworkefile\workbuddy\ai-runtime
set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
set AIRUNTIME_PROXY=http://127.0.0.1:7897
npm install
```

> 若 `npm install` 卡在下载 Electron 运行时二进制（公司网络/离线），先设国内镜像再装：
> `set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 然后重新 `npm install`。

### 1.2 验证环境就绪
确认 electron 二进制在位：

```
node_modules\.bin\electron.cmd --version
```

正常应输出 `43.x.x`（或你锁定的大版本）。若报「不是内部或外部命令」，说明 §1.1 没装好，先解决再继续。

---

## 2. 每次开验证窗口的环境变量（务必先设）

**每个新开的 CMD 窗口**都要先执行这三行（非交互，可整段贴）：

```
cd /d d:\vscodeworkefile\workbuddy\ai-runtime
set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
set AIRUNTIME_PROXY=http://127.0.0.1:7897
```

> 关键纪律（来自过往踩坑）：`npm run electron` 自带 `preelectron` 钩子会先 `tsc` 再搬 GUI 资源，**无需你手动 build**。但 PATH 必须指向 22.22.2，否则 `tsx.cmd`/electron 解析到别的 node 会出怪问题。

---

## 3. 已在本地确定性验证通过的项（你不必重跑）

以下是我在本地（无显示器，走确定性检查）已确认的事实，作为真机验证的前置信心：

| # | 验证项 | 结果 |
| --- | --- | --- |
| L1 | `tsc -p tsconfig.json` 编译 | **0 报错**，产出 `dist/gui/{main,preload,renderer}.js` + `dist/cli/index.js` |
| L2 | `npm run preelectron` 资源搬运 | `dist/gui/` 四件套齐全：`index.html, main.js, preload.js, renderer.js` |
| L3 | Core 侧链路（编译产物） | `node dist/cli/index.js serve` + `curl /api/health` → `{"ok":true,"version":"1.0.0","browserRunning":false}` |
| L4 | ESM `__dirname` polyfill 已编入 | `dist/gui/main.js` 第 12–15 行含 `fileURLToPath(import.meta.url)` + `const __dirname` |
| L5 | Windows spawn `.cmd` 带 `shell:true` | `tsx.cmd --version` 经 shell 输出 `tsx v4.23.1`，EXIT 0（不再 `EINVAL`） |

> 本地**无法**验证的部分：electron 窗口实际拉起、渲染层状态渲染、IPC 通道、场景 A/B 的真实 GUI 行为 —— 这些必须由你在本真机完成。

---

## 4. 验证矩阵总览

| 场景 | Core 来源 | 预期窗口文案（detail 行） | 验证什么 |
| --- | --- | --- | --- |
| **A** | 终端 A 已常驻 `serve` → GUI 复用 | `端口 8787 · 复用已有 Core` | 复用路径 + 不重复起 serve |
| **B** | 无 serve → GUI 自己 `spawn` Core | `端口 8787 · 本 GUI 新拉起 Core` | spawn 路径 + Core 子进程真正起来 + `/api/health` 200 |

两个场景**都要跑**，分别贴回输出（见 §7）。

---

## 5. 场景 A — 复用已跑 Core

### 终端 A（常驻 serve，先开、别关）
```
cd /d d:\vscodeworkefile\workbuddy\ai-runtime
set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
set AIRUNTIME_PROXY=http://127.0.0.1:7897
node_modules\.bin\tsx.cmd src\cli\index.ts serve --port 8787
```
> 正常会打印 Core 启动日志并常驻。保持它开着。

### 终端 B（启动 GUI）
新开 CMD，先设环境（§2），再：
```
npm run electron
```
`npm run electron` 会先跑 `preelectron`（自动 `tsc` + 搬资源），然后拉起 Electron 窗口。

### 预期
- 窗口标题 **「AI Runtime · 控制台」**，中央卡片：
  - 绿点 ● **「Core 已连接」**
  - 下方灰字 **「端口 8787 · 复用已有 Core」**
- 终端 A 的 serve 日志**继续正常滚动**（证明没新起一份 serve）。
- 终端 B（electron 侧）不应刷出 `Core 子进程启动失败` 之类错误。

### 收尾场景 A
- 直接 **Ctrl+C 关掉终端 B 的 electron**（窗口会随之关闭）。
- **终端 A 的 serve 应仍在跑**（这是「GUI 关了 CLI 还能连」的语义雏形，符合设计）。
- 验证：`netstat -ano | findstr :8787` 仍应看到监听（PID 属于终端 A 的 serve）——**这是预期，不是孤儿**。

---

## 6. 场景 B — GUI 新拉起 Core

### 步骤
1. 回到**终端 A**，按 **Ctrl+C** 停掉常驻 serve（确保 8787 现在没人监听）。
2. 确认端口已空：
   ```
   netstat -ano | findstr :8787
   ```
   应**无输出**（若还有，记下 PID，`taskkill /PID <pid> /F` 清掉再继续）。
3. 在**终端 B**（之前跑 GUI 的那个）再次执行：
   ```
   npm run electron
   ```
   这次没有外部 serve，GUI 应自己 `spawn` 一个 Core 子进程。

### 预期
- 窗口同样显示绿点 ● **「Core 已连接」**。
- 下方灰字为 **「端口 8787 · 本 GUI 新拉起 Core」**（关键区别点）。
- 终端 B 不应报 `spawn ... EINVAL` 或 `Core 子进程启动失败`。

### 终端 C（验 health 200）
再开一个 CMD，设好环境（§2），执行：
```
curl http://127.0.0.1:8787/api/health
```
预期返回 **HTTP 200** 且 body 类似：
```json
{"ok":true,"version":"1.0.0","browserRunning":false}
```

### 收尾场景 B（清理孤儿）
- 在**终端 B** 按 **Ctrl+C** 关 electron。
  - `main.ts` 的 `SIGINT` 处理器会调 `cleanup()` 杀掉 GUI 拉起的 Core 子进程，再 `app.quit()`。
- 等 1–2 秒，验证端口已释放：
  ```
  netstat -ano | findstr :8787
  ```
  **应无输出**（Core 子进程已被 cleanup 杀掉）。
- 顺带确认无残留 electron 进程：
  ```
  tasklist | findstr /I electron
  ```
  正常应无 `electron.exe`（若还有，说明窗口关了但 app 没退，用 `taskkill /F /IM electron.exe` 清掉）。

> ⚠️ **重要坑（设计使然）**：Step 1 的 `window-all-closed` **不**自动退出 app、也**不**杀 Core 子进程。所以**只点窗口右上角 X 关窗 ≠ 清理干净**——electron 进程和 Core 子进程会继续在后台跑。务必用 **Ctrl+C 终端**或 `taskkill` 收尾，否则会留下孤儿 serve（下轮场景 A 会被误判为「已复用」）。

---

## 7. 需贴回的三条输出（验证完成后发我）

请回贴以下内容，供我判定是否可 `git push`：

1. **场景 A 窗口文案**：截图或抄写窗口中央卡片的两行（应是 `Core 已连接` / `端口 8787 · 复用已有 Core`）。
2. **场景 B 窗口文案**：`Core 已连接` / `端口 8787 · 本 GUI 新拉起 Core`。
3. **场景 B 的 `curl /api/health` 输出**：完整 HTTP 响应（含 200 与 JSON body）。
4. **（附加）清理检查**：场景 B 收尾后 `netstat -ano | findstr :8787` 的输出（应为空）+ `tasklist | findstr /I electron` 的输出（应无 electron.exe）。

---

## 8. 通过 / 失败判定标准

| 判定 | 条件 |
| --- | --- |
| ✅ 通过 | 场景 A 显示「复用已有 Core」；场景 B 显示「本 GUI 新拉起 Core」且 `curl` 返回 200 + 合法 JSON；场景 B 收尾后 8787 无监听、无孤儿 electron。 |
| ❌ 失败 | 任一场景窗口红点「Core 未连通」；场景 B `curl` 非 200 / 超时；或收尾后 8787 仍被不明进程占用。 |

任一项失败，把对应终端的**完整报错文本**发我，对照 §9 排查。

---

## 9. 故障排查对照表（5 个已修 bug 的回归识别）

以下均为**本地已修复**的问题。若真机出现对应症状，说明相关修复未生效（不太可能，但留作排查）：

| 症状 | 含义 | 对应修复 |
| --- | --- | --- |
| electron 主进程一启动就崩，终端报 `ReferenceError: __dirname is not defined` | ESM 产物缺 `__dirname` | `main.ts` 顶部 `fileURLToPath(import.meta.url)` polyfill（L4） |
| 窗口一直「正在连接 Core 服务…」或「Core 未连通」，但终端 A 的 serve 明明在跑 | Core 路径拼错（`process.cwd()` 不可信） | 改用 `REPO_ROOT`（dist/gui/main.js 上溯两级）走 `dist/cli/index.js` |
| 窗口空白 / 控制台 `Failed to load ./renderer.js (404)` / 状态卡在「正在连接」 | 资源没搬全 | `scripts/copy-gui-assets.js` 循环 copy `index.html, renderer.js, preload.js` 三件套 |
| `npm run electron` 在 `preelectron` 阶段直接报错 `ReferenceError: require is not defined` | 脚本自身在 `type:module` 下用 CJS | `copy-gui-assets.js` 改 `import` + ESM polyfill |
| 场景 B 窗口红点「Core 未连通」，electron 终端刷 `[gui] Core 子进程启动失败: Error: spawn ... EINVAL` | Windows 下 spawn `.cmd` 缺 shell | `spawn(..., { shell: true })`（L5） |
| **窗口永久卡「正在连接 Core 服务…」、点「重新检测」毫无反应、electron 终端无任何报错** | **preload 脚本被编译成 ESM（`import` 语句），但 Electron 对 `.js` preload 默认按 CommonJS 加载 → `SyntaxError` 致 preload 整体未执行 → `window.airuntime` 未挂载 → 渲染层 `api.onCoreStatus` 直接崩、按钮监听器都没绑上**（此条特征：**按钮点了完全没反应**） | **`tsconfig.preload.json`（`module: CommonJS`）单独编译 `preload.ts` 为 CJS；`build` 脚本改为 `tsc -p tsconfig.json && tsc -p tsconfig.preload.json`；现已本地验证 `dist/gui/preload.js` 为 `require('electron')` 形式（L4 修复后）。重新 `npm run electron` 会自动重建。** |
| **preload 修好后窗口仍卡「正在连接」，但点「重新检测」按钮有反应（能切到绿/红）** | **IPC 时序竞态**：主进程 `main()` 在 `createWindow()` 异步 `loadFile` 尚未执行渲染层脚本时就 `send('core:status')`，渲染层 `onCoreStatus` 监听器还没注册 → 初始推送丢失 → 窗口永久停静态 HTML 的「正在连接」。（此条特征：**按钮点了有反应**，只是初始不自动变） | **双层修复**：① 渲染层 `renderer.ts` 加载末尾主动 `api.pingCore()` 自拉状态（自己发自己收，不依赖主进程推送时序）；② 主进程 `pushStatus()` 用 `webContents.once('did-finish-load', ...)` 兜底重发。已本地验证编入 `dist/gui/{main,renderer}.js`，build 退出 0。重新 `npm run electron` 自动重建。** |

> 颜色 typo（`.dot.bad` 的 `box-shadow` 曾误写绿 `#3ddc84` 周边值）已修为红 `#ff5c5c`，不影响连通逻辑，仅视觉。

---

## 10. 完成后的下一步

- 你贴回 §7 三条输出且判定 ✅ 通过后，**由你确认**我再执行 `git push`（当前本地领先 `origin/master` 的 commit 含本手册所列修复；preload CJS + IPC 竞态两处修复尚未 commit，验证通过后一并提交）。
- push 前我会照例做严谨审查（ls-files / status / check-ignore / 仅扫已跟踪文件泄露 / ls-remote 核对 SHA）。
- 真机验证仅需本手册，无需 provider `storageState`（Step 1 不触发浏览器会话）。

---
*本手册由 Senior Developer 编写。最新修复：① preload 改 CommonJS 编译（Electron preload 加载器对 `.js` 默认 CJS），解决窗口卡「正在连接」+ 按钮无反应；② 渲染层加载即主动 `pingCore()` + 主进程 `pushStatus` 用 `did-finish-load` 兜底，消除 IPC 初始推送时序竞态。两者均已本地验证编入 `dist`、build 退出 0。*
