# AI Runtime v2.0 — 技术路线与实施方案

> 基于《AI_Runtime_v1.0_Architecture_Specification.md》架构规范 + 《AIRuntime项目—待优化需注意事项》讨论补充，整合优化后的完整方案。
> Version: 1.0 (MVP) | 更新时间: 2026-07-29

---

## 一、项目介绍

### 1.1 核心定位

AI Runtime 是一个 **Browser Runtime**，不是 AI 聚合平台，不是聊天软件，不是 Agent。

它负责将任何可在 Chromium 浏览器中正常工作的 AI Web，转换为可供外部程序调用的统一执行节点（Execution Node）。Runtime 不关心调用者是谁——Hermes、Claude Code、Python、CLI 或其他 Agent 都只是调用方，Runtime 仅负责执行。

### 1.2 设计哲学

| 原则 | 含义 |
|---|---|
| Memory belongs to the Agent | 记忆归调用方 |
| Reasoning belongs to the Agent | 推理归调用方 |
| Execution belongs to the Runtime | 执行归 Runtime |
| Runtime is Transport, not Intelligence | Runtime 是传输层，不是智能层 |
| Runtime is Stateless by default | 默认无状态 |
| GUI is Management / CLI is Invocation | GUI 管理生命周期，CLI 是调用入口 |

### 1.3 系统架构（数据流）

```
User → Hermes（或其他调用方）→ AI Runtime → Chromium → AI Web → AI Runtime → Hermes → User
```

### 1.4 核心模块

| 模块 | 职责 |
|---|---|
| Runtime Core | 统一生命周期管理 |
| Provider Manager | 维护所有 AI Provider |
| Browser Manager | 统一 Chromium 实例 |
| Session Manager | 维护登录状态（Session 持久化，Conversation 不保留） |
| Execution Engine | 执行浏览器自动化 |
| Response Extractor | 统一提取 Markdown 回复 |

### 1.5 MVP 范围

- **必须实现**：Chromium 集成、Provider 登录、Session 持久化、New Chat、Prompt 输入、回复提取、CLI、GUI、Runtime 后台运行
- **暂不实现**：自动路由、Browser Pool、多账号、Vision、OCR、智能调度、Prompt 优化、Agent 协作
- **执行模式**：MVP 先做 Single（单 Provider 调用），Parallel 提供基础框架

### 1.6 默认执行流程

```
接收 Prompt → Provider → New Chat → Send Prompt → 等待回复完成 → 提取 Markdown → 返回调用方
```

每次创建新聊天，Session 保留，Conversation 不保留。

### 1.7 项目边界

Runtime 永远只是执行层。调用 Runtime 由用户决定。Runtime 不关心调用来源，唯一职责：输入 Prompt → 执行 AI Web → 输出结果。除此之外，不承担任何智能能力。

---

## 二、技术路线

### 2.1 技术选型

| 层次 | 选型 | 理由 |
|---|---|---|
| 浏览器自动化 | Playwright（Chromium） | 原生支持 Chromium、API 成熟、能拦截网络请求、支持持久化 Session、Node/Python 双语言绑定 |
| 运行时框架 | Node.js + TypeScript | Playwright 一等支持、CLI/GUI 生态成熟、与 Chromium 同源 |
| CLI 框架 | Commander.js + Inquirer | 轻量、符合 `airuntime run --provider chatgpt --prompt "Hello"` 的设计 |
| GUI 框架 | Electron | 复用 Chromium 内核、Node 生态直接调用 Runtime Core、Provider 登录态可视化 |
| Session 持久化 | Playwright storageState（JSON） | 原生能力，保存 cookie + localStorage，重启即恢复登录 |
| 进程管理 | Runtime 作为本地常驻服务（HTTP/IPC） | GUI 启停、CLI 通过 IPC 调用，避免每次冷启动浏览器 |
| 回复提取 | 复制按钮 + 剪贴板（主）→ DOM 选择器 + turndown（fallback） | 复用 Provider 自己的 Markdown 序列化逻辑，保证格式准确性 |

### 2.2 架构分层

```
┌─────────────────────────────────────────────────┐
│  CLI (Commander)    │    GUI (Electron)          │  ← 入口层
├─────────────────────────────────────────────────┤
│            Runtime Core（生命周期）                │  ← 核心层
├────────┬──────────┬──────────┬───────────────────┤
│Provider│ Browser  │ Session  │  Execution        │  ← 模块层
│Manager │ Manager  │ Manager  │  Engine           │
├────────┴──────────┴──────────┴───────────────────┤
│         Response Extractor（Markdown）             │  ← 输出层
├─────────────────────────────────────────────────┤
│           Playwright + Chromium                  │  ← 底层
└─────────────────────────────────────────────────┘
```

### 2.3 关键技术决策

| 决策点 | 结论 | 说明 |
|---|---|---|
| 输入方式 | 模拟粘贴（CDP Input.insertText 或构造 paste 事件） | 不逐字符敲键、不劫持前端框架内部状态、不碰私有接口 |
| 输出提取 | 优先点击页面"复制"按钮读剪贴板 | 复用 Provider 自己的 Markdown 序列化逻辑；DOM 提取 + turndown 作为没有复制按钮时的 fallback |
| 回复完成判断 | 多信号共识判断，不依赖单一信号 | 见 2.4 节 |
| GUI 定位 | 纯状态面板 | 登录管理 + 在线状态 + 日志，不做对话可视化、不做手动调用入口 |

### 2.4 回复完成判断（核心技术难点）

这是整个项目实际最难的部分，采用三信号组合 + 超时兜底：

- **信号 A（主）**：停止生成按钮消失 / 发送按钮恢复可点
- **信号 B（辅助确认）**：MutationObserver 监听回复容器，连续 1.5-2s 无实质性 DOM 变更
  → 只监听 characterData / 文本节点变化，过滤代码高亮、公式渲染等异步渲染造成的假变更
- **信号 C（最高优先级，若可拿到）**：网络层 SSE 连接关闭 / 流式请求 response.finished
  → 优先级高于 A+B，能拿到就直接采信
- **超时兜底**：如 90s 未判定完成，强制判定或报错，防止卡死

**已知的坑（做 Provider Adapter 时逐个处理）**：

- **假完成态**：网络抖动导致短暂显示"完成"UI 又恢复生成，需二次确认
- **多轮渲染**：代码块先出文字后异步高亮，DOM 会在"文字已完成"后再抖一下，容易被信号 B 误判为"还在生成"
- **审核/重试横幅**：生成完后出现的"重新生成"引导 UI 可能被信号 B 误当成变更

---

## 三、Provider 适配器接口（核心抽象）

这是全项目唯一需要跨 Provider 复用的核心抽象，P0 之前必须定义清楚：

```typescript
interface ProviderAdapter {
  /** 打开新聊天 */
  openNewChat(page: Page): Promise<void>;

  /**
   * 发送 Prompt
   * 内部判断输入框类型：
   * - 普通 <textarea> / <input />：page.fill() / locator.type()
   * - contenteditable 富文本框：CDP Input.insertText 或构造带 clipboardData 的 paste 事件
   */
  sendPrompt(page: Page, prompt: string): Promise<void>;

  /**
   * 等待回复完成
   * 内部按信号 A/B/C 组合逻辑实现，各信号的选择器/阈值可配置
   */
  waitForResponse(page: Page): Promise<void>;

  /**
   * 提取回复
   * 优先复制按钮 + 剪贴板，fallback 到 DOM + turndown
   */
  extractResponse(page: Page): Promise<string>;

  /**
   * 检查 Session 是否仍然有效（在线状态探测）
   * 注意：应传入独立的探测用 page，不复用 Execution Engine 执行调用时的 page 实例
   */
  checkSessionValid(page: Page): Promise<boolean>;
}
```

---

## 四、新增模块细节

### 4.1 Session 在线状态探测（服务于 GUI 状态面板）

- 与"回复完成判断"是完全独立的逻辑，不混在一起、不共用同一个 page 实例
- 探测方式：定期打开页面判断是否跳转到登录页（轻量，不需要真正发 prompt）
- 归属模块：Browser Manager / Session Manager 层，不进 Execution Engine

### 4.2 输入框类型判断（Execution Engine 内部分支逻辑）

- 普通 `<textarea>` / `<input />`：`page.fill()` / `locator.type()` 即可
- contenteditable 富文本框（ChatGPT、Claude 官网等主流形态）：`fill()` 常失效，需用 CDP `Input.insertText` 或构造带 `clipboardData` 的 paste 事件 dispatch

### 4.3 调试手段

因为是纯 CLI 工具，运行时无可视化窗口，需要系统性的调试手段：

- **开发/调试阶段**：用 headed 模式跑（`headless: false`），验证选择器和信号阈值；跑通后切回 headless 做正式 CLI，两者不冲突
- **事后回放**：用 Playwright `trace.zip`（`tracing.start({ screenshots, snapshots })`）替代实时盯屏
- **自动截图**：判定完成瞬间自动截图存档，尤其是失败场景
- **信号特征库**：关键信号值（按钮状态、DOM mutation 时间戳、SSE 是否关闭）落日志，逐步积累成"各 Provider 信号特征库"

---

## 五、实施方案

### 5.1 阶段划分

```
P(-1)  可行性验证 ← 前置排雷，不产出正式代码
  ↓
P0    骨架搭建 + Provider 适配器接口定义（base.ts 契约先行）
  ↓
P1    Session 持久化 + 在线状态探测
  ↓
P2    执行引擎（输入框分支逻辑 + 三信号回复完成判断）
  ↓
P3    回复提取（复制按钮优先 + DOM fallback）
  ↓
P4    CLI 入口
  ↓
P5    GUI 状态面板（纯管理，无对话可视化）
  ↓
P6    常驻服务 + IPC
```

### 5.2 P(-1)：可行性验证（半天到一天）

不产出正式代码，只做验证，在正式投入 P0 骨架代码前排雷：

- **反检测验证**：对目标 Provider 逐个跑一次性验证（能否稳定登录 + 保持 session 不被封）。ChatGPT/Gemini 等对自动化有主动指纹识别，代码质量再高也可能被直接拦，这一步决定了 MVP 实际能覆盖的 Provider 列表
- **模拟粘贴验证**：对 contenteditable 输入框验证模拟粘贴是否被前端正常捕获
- **信号 A 验证**：对每个目标 Provider 找到"停止生成/发送恢复"的选择器，确认信号 A 可用

成本很低（不到一天），但能避免"整个方案对某个核心 Provider 根本跑不通"的后期返工。

### 5.3 P0：骨架搭建 + 接口定义

项目结构：

```
ai-runtime/
├── src/
│   ├── core/           # Runtime Core（生命周期）
│   ├── providers/      # Provider 适配器
│   │   ├── base.ts     # Provider 抽象接口（契约先行）
│   │   └── chatgpt.ts  # 首个适配器
│   ├── browser/        # Browser Manager（Chromium 管理）
│   ├── session/        # Session Manager（storageState + 在线探测）
│   ├── execution/      # Execution Engine
│   ├── extractor/      # Response Extractor
│   └── cli/            # CLI 入口
├── electron/           # GUI 状态面板
├── data/sessions/      # storageState 存储
└── package.json
```

P0 产出：

- Provider 适配器接口定义（base.ts）
- Runtime Core 骨架
- Playwright + Chromium 集成，能启动浏览器、加载指定 Provider 页面

### 5.4 P1：Session 持久化 + 在线状态探测

- 首次运行：打开 Chromium，用户手动登录 Provider，保存 `storageState` 到 `data/sessions/{provider}.json`
- 后续运行：加载 `storageState`，跳过登录
- 在线状态探测：定期打开页面判断是否跳转登录页，结果上报 GUI 状态面板
- Session 失效时通知 GUI 重新登录

### 5.5 P2：执行引擎

```typescript
// 伪代码
async function execute(provider: string, prompt: string): Promise<string> {
  const page = await browser.newPage({ storageState: `sessions/${provider}.json` });
  const adapter = providerManager.get(provider);

  await adapter.openNewChat(page);
  await adapter.sendPrompt(page, prompt);   // 内部判断 input/textarea vs contenteditable
  await adapter.waitForResponse(page);      // 三信号 A/B/C 共识判断
  const markdown = await adapter.extractResponse(page);  // 复制按钮优先，DOM fallback

  await page.close();
  return markdown;
}
```

### 5.6 P3-P6（按阶段推进）

| 阶段 | 目标 | 关键产出 |
|---|---|---|
| P3 | 回复提取 | 复制按钮 + 剪贴板（主）→ DOM + turndown（fallback），统一输出 Markdown |
| P4 | CLI 入口 | `airuntime run --provider chatgpt --prompt "Hello"`，返回 Markdown |
| P5 | GUI 状态面板 | Electron 界面：启停、登录管理、在线状态、日志查看、设置（不做对话可视化、不做手动调用入口） |
| P6 | 常驻服务 | Runtime 后台运行 + IPC，CLI/GUI 共享同一个 Runtime 实例 |

---

## 六、风险与应对

| 风险 | 影响 | 应对 |
|---|---|---|
| AI Web 页面结构变更 | 选择器失效，提取失败 | 选择器配置化，优先用 data-* 属性或 ARIA，提供手动修正入口 |
| 登录态过期 | Session 失效 | Session Manager 检测失效 → 通知 GUI 重新登录 |
| 回复完成判断困难 | 不知道 AI 是否说完 | 三信号 A/B/C 共识 + 90s 超时兜底，逐 Provider 处理假完成态/多轮渲染/审核横幅 |
| 反自动化检测 | 被识别为 bot | P(-1) 前置验证 + Playwright stealth 模式 + 模拟粘贴而非逐字输入 |
| 并发隔离 | 多 Provider 互相影响 | MVP 单实例串行，V2 再做 Browser Pool |

---

## 七、未来版本演进

| 版本 | 内容 |
|---|---|
| V2 | Parallel 完整实现、Provider SDK、配置化 Provider |
| V3 | Browser Pool、多账号、Provider 插件生态、智能恢复 |

---

## 八、总结

AI Runtime 是 Browser Runtime。Hermes 是大脑，Runtime 是执行器，AI Web 是计算节点。三者职责明确、完全解耦。MVP 坚持最小可行原则，只解决"浏览器 AI 可调用"这一件事情。

相比初版方案，本次优化的核心修正：

- 输入方式：从"模拟敲键"改为"模拟粘贴"（CDP Input.insertText / paste 事件）
- 输出提取：从"DOM 优先"反转为"复制按钮 + 剪贴板优先"，DOM + turndown 降为 fallback
- 回复完成判断：从一句话展开为 A/B/C 三信号共识 + 超时兜底，明确三个已知坑
- 新增 P(-1) 可行性验证：前置反自动化检测风险，成本不到一天，避免后期返工
- Provider 适配器接口：从 P0 内部任务提升为 P0 之前必须定义的契约（5 个方法）
- 新增 Session 在线状态探测：与执行引擎解耦，不共用 page 实例
- 明确调试手段：headed 开发 + trace.zip 回放 + 自动截图 + 信号特征库积累
