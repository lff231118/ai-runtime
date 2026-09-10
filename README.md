# AI Runtime v2.0

Browser Runtime：把任意在 Chromium 里能跑的 AI Web 变成可被外部程序调用的统一执行节点。

> Runtime 是传输层，不是智能层。记忆/推理归调用方，执行归 Runtime。

## 阶段进度

| 阶段 | 状态 | 说明 |
|---|---|---|
| P(-1) 可行性验证 | ✅ 完成 | 自动扫描 + 真实 DOM 侦察（`npm run inspect`）；早期靠静态扫描猜的选择器已被实跑逐一纠正 |
| P0 骨架 + 接口 | ✅ 完成 | 项目结构 + ProviderAdapter 契约 + Playwright 集成 |
| P1 Session 持久化 | ✅ 完成 | storageState 持久化 + 首次登录 + 在线状态探测 SessionWatcher |
| P2 执行引擎 | ✅ 7/7 实跑闭环 | qwen / qianwen / deepseek / gemini / chatgpt / claude / yuanbao 全部端到端跑通 |
| P3 回复提取 | ✅ 可用 | 复制按钮 + 剪贴板优先（自动 hover 唤出操作栏），DOM + turndown 兜底 |
| P4 CLI 入口 | ✅ 可用 | `airuntime run --provider <name> --prompt "..." [--headed] [--debug]` |
| P5 GUI 面板 | ✅ 完成 | Step 1-5 全完成（Electron 最小闭环 / 在线状态 / 启停+操作日志 / 登录管理 / 设置面板）；设置面板 `f2f0490`（/api/settings GET/PUT/restart + captureMode/debug 热生效 + proxy 诚实要求重启） |
| P6 常驻服务 | ✅ 完成 | HTTP 薄包装契约全实现（health/providers/control/settings/login/run + status/logs SSE）✅ + GUI spawn Core 子进程 `src/gui/main.ts` ✅ + `airuntime serve` 独立口子 ✅ + CLI run 复用常驻（连不上降级冷启动）✅(fb4031e 真机验证) + 登录后常驻生命周期回写 ✅(fde6bff，修 §6 不一致) |
| P7a GUI 验收闭环 | ✅ 完成 | GUI 运行时关键事件自动落盘 `data/debug/gui-events.log`（gitignored）；`src/debug/verify-p7-gui-log.ts` 读日志断言 G1/G3/G6/G9 齐全 + SSE 重连错误 0；G9b 经代码（`applySettings` 仅代理值变才 `requiresRestart:true`）+ 日志双重确认是正确语义，非 bug（c734289 落盘机制 + ee89e0c G9b 条件断言修正）；**真机 headed 验收 8/8 全绿、0 错误级** |
| P7b 打包收口 | ✅ 完成 | 坑1 `main.ts` spawn 改独立 node 跑 `dist/cli/index.js`（`resolveNodeBin` 分级解析 + 真实验证 harness `verify-p7b-spawn-node.ts` / `verify-p7b-node-resolution.ts` 跑通）+ `asar:false`；坑2 `package.json.main` 改指 `dist/gui/main.js`；引入 `electron-builder.yml` + `pack`/`dist` 脚本；`windowsHide` 消除附带黑色终端窗口 + `core-stdio.log` 落盘便于排错（`f1b9a15`）；真机复验终端不弹 + `gui-events.log`/`core-stdio.log` 断言全绿 |

> 关键架构/修复决策与已知局限见 [`docs/decisions-log.md`](docs/decisions-log.md)。

### 已支持的 Provider

「✅ 实跑闭环」= 真实账号下 `run` 全链路跑通并输出正确 Markdown；「⏳ 待验证」= 仅有静态扫描猜测值，**未经实跑，大概率不准**。

| Provider | 状态 | input | stop（信号 A） | copy | container |
|---|---|---|---|---|---|
| **qwen** | ✅ 实跑闭环 | `textarea.message-input-textarea` | 留空（回复过快不出现） | `.response-message-footer [aria-label="复制"]` | `.qwen-chat-message-assistant .custom-qwen-markdown` |
| **deepseek** | ✅ 实跑闭环 | `textarea` | 留空 | `div[role="button"]:has(path[d^="M6.14929 4.02032"])` | `.ds-markdown.ds-assistant-message-main-content` |
| **gemini** | ✅ 实跑闭环 | `div[contenteditable="true"]`（Quill） | `[aria-label="停止回答"], [aria-label="Stop response"]` | 留空（复制在二级菜单内）→ 走 DOM 兜底 | `.model-response-text` |
| **chatgpt** | ✅ 实跑闭环 | `div[contenteditable="true"][role="textbox"]` | `[data-testid="stop-button"]`（缺失自动降级信号 B） | `[data-testid="copy-turn-action-button"]` | `div.markdown.prose` |
| **claude** | ✅ 实跑闭环 | `div[contenteditable="true"]`（tiptap/ProseMirror） | `[aria-label="Stop response"]`（缺失自动降级信号 B） | `[data-testid="action-bar-copy"]` | `div.group.group\/message-row`（Tailwind 命名组含 `/`，Playwright 须转义 `\/`） |
| **qianwen** | ✅ 实跑闭环 | `[data-chat-input-shell="true"] [contenteditable="true"]` | 留空（→ 信号 B） | 留空（复制按钮 hover 才渲染，未实测；走 DOM 兜底） | `.qk-markdown.qk-markdown-complete` |
| **yuanbao** | ✅ 实跑闭环 | `div.ql-editor` | 留空（→ 信号 B） | `[aria-label="复制"]` | `.hyc-content-md.hyc-content-md-done` |

> qwen / qianwen / deepseek / yuanbao 为国产站点，无需代理；gemini / chatgpt / claude 需代理，且首跳易遇瞬时断连——已内置导航重试（3 次退避）。

> 千问 / 元宝 均在真实账号下完成多样本双轨实跑验证（`captureMode: 'primary'`）：千问 6 样本、元宝 7 样本，均跑通并输出正确 Markdown，状态标「✅ 实跑闭环」无误（与上方定义一致，非「⏳ 待验证」）。

## 快速开始

```bash
npm install
npx playwright install chromium   # 首次需下载 Chromium
npm run build
node dist/cli/index.js run --provider chatgpt --prompt "Hello"
```

## 目录结构

```
src/
  core/        Runtime Core（生命周期）
  providers/   Provider 适配器（base.ts 契约 + 7 个实现：qwen / qianwen / deepseek / gemini / chatgpt / claude / yuanbao）
  browser/     Browser Manager（Chromium 管理）
  session/     Session Manager（storageState + 在线探测）
  execution/   Execution Engine
  extractor/   Response Extractor
  network/     网络层监听与协议解析（ResponseListener + protocols.ts 帧提取）
  server/      RuntimeHttpServer（固定 127.0.0.1:8787 常驻 HTTP 服务）
  config/      配置与常量（DEFAULT_HARD_CAP_MS 等）
  gui/         Electron GUI：main.ts 主进程 + renderer.ts 渲染进程（P5 / P7）
  cli/         CLI 入口
  verify/      P(-1) 可行性验证脚本
  debug/       调试 / 验收 harness
docs/          方案与决策文档（decisions-log.md 等）
data/sessions/ storageState 存储

> 注：早期 P5 规划阶段的占位文件 `electron/main.ts`（仅一句 `console.log` 占位、从未被编译）已于 2026-09-10 删除；GUI 实际实现一直在 `src/gui/`。
```

## GUI 验收日志（P7）

GUI 运行时把关键事件（连接 8787 / 启停 / 登录 / 设置保存 / 重启 / 状态流重连）自动落盘到
`data/debug/gui-events.log`（jsonl，gitignored，每次 GUI 启动以 `session:start` 分段）。

在线探测诊断（hydration 耗时 / 各候选可见性 / online·offline 判定）落在同目录 `data/debug/session-watch.log`（2026-08-31 新增，排查「已过期」假阳性优先看，详见 decisions-log §17）；Core 子进程 stdout 在 `data/debug/core-stdio.log`（日志时间戳为 UTC，读时 +8h，见 decisions-log §12）。

真机验收流程：
```bash
npm run preelectron && npm run electron   # 带显示器机器，逐项点 G1-G11 后关窗
npx tsx src/debug/verify-p7-gui-log.ts    # 读日志，断言关键验收项齐全 + 有无错误，出报告到 data/debug/p7-gui-log-report.json
```
workbuddy 直接读该日志/报告即可，无需人工把验收现象贴回对话。

> 这是「验收闭环优先自动落盘」约定的落地（见 docs/p7-gui-acceptance-packaging-plan.md）。
