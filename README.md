# AI Runtime v2.0

Browser Runtime：把任意在 Chromium 里能跑的 AI Web 变成可被外部程序调用的统一执行节点。

> Runtime 是传输层，不是智能层。记忆/推理归调用方，执行归 Runtime。

## 阶段进度

| 阶段 | 状态 | 说明 |
|---|---|---|
| P(-1) 可行性验证 | ✅ 完成 | 自动扫描 + 真实 DOM 侦察（`npm run inspect`）；早期靠静态扫描猜的选择器已被实跑逐一纠正 |
| P0 骨架 + 接口 | ✅ 完成 | 项目结构 + ProviderAdapter 契约 + Playwright 集成 |
| P1 Session 持久化 | ✅ 完成 | storageState 持久化 + 首次登录 + 在线状态探测 SessionWatcher |
| P2 执行引擎 | ✅ 5/5 实跑闭环 | qwen / deepseek / gemini / claude / chatgpt 全部端到端跑通 |
| P3 回复提取 | ✅ 可用 | 复制按钮 + 剪贴板优先（自动 hover 唤出操作栏），DOM + turndown 兜底 |
| P4 CLI 入口 | ✅ 可用 | `airuntime run --provider <name> --prompt "..." [--headed] [--debug]` |
| P5 GUI 面板 | 进行中 | Step 1-4 完成（Electron 最小闭环 / 在线状态 / 启停+操作日志 / 登录管理）；剩 设置面板 |
| P6 常驻服务 | 进行中 | HTTP 薄包装骨架 ✅(c49591f) + CLI run 复用常驻服务 ✅(fb4031e，真机验证) + 登录后常驻生命周期回写 ✅(fde6bff，修 §6 不一致)；剩 设置面板(P5 Step5, /api/settings 当前 501) |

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

> qwen / deepseek 为国产站点，无需代理；gemini / chatgpt / claude 需代理，且首跳易遇瞬时断连——已内置导航重试（3 次退避）。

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
  providers/   Provider 适配器（base.ts 契约 + chatgpt.ts 首个实现）
  browser/     Browser Manager（Chromium 管理）
  session/     Session Manager（storageState + 在线探测）
  execution/   Execution Engine
  extractor/   Response Extractor
  cli/         CLI 入口
  verify/      P(-1) 可行性验证脚本
electron/      GUI 状态面板（P5）
data/sessions/ storageState 存储
docs/          方案文档
```
