# AI Runtime v2.0 — 端到端验证 Runbook

> 适用阶段：P(-1) 选择器已全部采集并回填（chatgpt/claude/qwen/gemini/deepseek/qianwen/yuanbao），  
> 本文件用于**真实站点端到端验证**——确认引擎在真实页面上「粘贴 → 三信号判定完成 → 提取 Markdown」链路可用。  
> 选择器采集请见 `P-1-verification-guide.md`；本文只管「真跑一遍」。

---

## 0. 前置条件（一次性）

| 项     | 说明                                                                |
| ----- | ----------------------------------------------------------------- |
| 目录    | `D:\vscodeworkefile\workbuddy\ai-runtime`                         |
| Node  | ≥ 18（你已 22.22.2，OK）                                               |
| 依赖    | 已 `npm install`（之前做过）                                             |
| 浏览器   | 首次需 `npx playwright install chromium`（只装一次）                       |
| 账号/网络 | 目标站点需登录态；**qwen / deepseek / qianwen / yuanbao 国产站点无需代理**，chatgpt/claude/gemini 需对应网络 |

---

## 1. 命令总览

```bat
cd /d D:\vscodeworkefile\workbuddy\ai-runtime
```



| 目的                       | 命令                                                                        | 是否需账号 |
| ------------------------ | ------------------------------------------------------------------------- | ----- |
| **引擎自检**（本地 mock，不碰真实站点） | `npm run verify:engine`                                                   | 否     |
| **采集/复采选择器**（P(-1)，可选）   | `npm run verify:p-1 -- --provider <name>`                                 | 是     |
| **首次登录建会话**              | `npx tsx src/cli/index.ts login --provider <name>`                        | 是     |
| **端到端执行**                | `npx tsx src/cli/index.ts run --provider <name> --prompt "<文本>" --headed` | 是     |

> ⚠️ **未执行 `npm run build` 前没有 `airuntime` 全局命令**，统一用 `npx tsx src/cli/index.ts ...`。  
> 若想用 `airuntime` 简写，先 `npm run build`，之后可用 `npx airuntime run ...`。

---

## 2. 标准验证流程（每个 Provider 都走一遍）

### 第 1 步：首次登录（建会话，只需一次）

```bat
npx tsx src/cli/index.ts login --provider qwen
```

- 会弹出**可见浏览器**，自动跳到该站登录页（qwen/gemini 等会跳 Google OAuth）
- **请在本窗口手动完成登录，不要手动关闭窗口**——脚本每 2 秒轮询「输入框是否可见」来判定登录成功，成功后才自动保存并关闭
- 默认最长等待 **10 分钟**；账号/网络慢可加 `--login-timeout 1200000`（20 分钟）
- 登录态保存到 `data/sessions/qwen.json`，之后该 Provider 不再需要手动登录

> ⚠️ **已修复的坑**：旧版 `login` 一打开就等输入框（30s 超时），未登录跳 OAuth 页没有输入框会直接报错关页。现改为「只导航 + 轮询会话状态」，**不会再因等输入框而提前关页**。
- 登录成功后脚本自动关闭，登录态保存到 `data/sessions/qwen.json`
- 之后该 Provider 不再需要手动登录（`run` 会直接加载该文件）

### 第 2 步：端到端执行

```bat
npx tsx src/cli/index.ts run --provider qwen --prompt "用一句话介绍北京" --headed
```

- `--headed` = 可见浏览器，方便你现场看信号 A/B 是否判定准确（**验证阶段务必加**）
- 执行顺序：加载登录态 → 开新对话 → 模拟粘贴 prompt → 等回复完成（信号 A/B）→ 复制按钮提取 Markdown → 输出到终端

### 第 3 步：检查与记录

请把以下信息发回：

1. 终端打印的 `===== MARKDOWN =====` 之后是否为**真实回复**（不是空、不是你自己的提问、不是乱码）
2. 有无报错（贴终端报错文本）
3. 整体耗时是否合理（正常应 < 60s）：
   - **primary provider**（chatgpt/claude/deepseek/qwen，走信号 C 网络权威）：`waitForResponse` 整体硬上限 **120s**（`BaseWebChatAdapter.WAIT_RESPONSE_HARD_CAP_MS`）。当 DOM 容器选择器失效时网络通道会兜底补全慢速 provider——**qwen 实测 ~98.5s 属合法耗时**，调用方客户端超时须设 ≥120s，不要用旧的 90s。
   - **shadow provider**（gemini，仅信号 B 兜底）：最长 **90s** 超时（信号 B 内部硬超时 `min(timeout, 90_000)`）。
   - 注：旧的「整体 90s」约定仅适用于 shadow/信号 B 路径；primary 路径自 P0-2 起上限已上调为 120s（2026-08-26 收敛，对应 commit 见 closing-plan）。

---

## 3. 各 Provider 重点盯防

| Provider     | 当前选择器状态                                                     | 验证重点                                                                             |
| ------------ | ----------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **chatgpt**  | stop+copy+container 全验证                                     | 跑一遍 sanity 即可，预期最稳                                                               |
| **claude**   | 同上                                                          | 同上                                                                               |
| **qwen**     | 全回填，但 `pasteWorks:false`                                    | ⚠️ **重点看粘贴是否真正生效**：若输入框没收到文字 / 回复为空，多半是 `inputSelector` 命中的不是真输入框，需补精确选择器        |
| **gemini**   | copy+container 已验证，**stop 留空**                              | 靠**信号 B**（最后一个 `.model-response-text` DOM 稳定）判完成；确认等待时长合理——不早回（回复没写完）、不卡（90s 超时） |
| **deepseek** | copy+container 已验证（copy 用 `:has(path[d^=...])`），**stop 留空** | 同 gemini 靠信号 B；确认复制按钮在真实页面稳定命中、提取非空                                              |
| **qianwen**  | 全回填（与 qwen 是**不同** provider！国内版双域名 www.qianwen.com） | ⚠️ 重点同 qwen：粘贴是否真正生效；注意 **qianwen ≠ qwen**                                        |
| **yuanbao**  | 全回填，复制按钮 hover 才渲染（走 DOM 兜底）                      | 重点看回复提取完整性；`[](@replace=N)` 占位符由代码 strip（见 decisions-log §14.2）                          |

> gemini / deepseek 没有 stop 按钮，完成判定完全依赖信号 B，是验证的**高风险点**，务必用 `--headed` 现场观察。

---

## 4. 常见异常 → 怎么反馈

| 现象             | 可能原因                             | 反馈方式                                     |
| -------------- | -------------------------------- | ---------------------------------------- |
| 输出为空 / 取到自己提问  | 容器或复制按钮选择器在真实页面失效                | 贴终端输出 + 该站点 DevTools 里回复区/复制按钮的 selector |
| 提前返回（回复明显没写完）  | 信号 B 阈值（tol）过松 / 命中了旧消息容器        | 贴终端耗时；说明「几秒就返回了」                         |
| 卡住到 90s 超时（仅 shadow/信号 B 路径） | 信号 B 没监测到 DOM 变化（容器选择器不对 / 多轮取错） | 贴终端输出；primary provider 的超时上限是 120s（见 §2.3），非 90s |
| 粘贴没进去（qwen 高危） | `inputSelector` 不是真输入框           | 在 DevTools 复制真实输入框 selector 发我           |
| 登录态失效          | storageState 过期 / 多账号冲突          | 重跑 `login` 命令                            |

---

## 5. 建议执行顺序（由易到难）

1. `npm run verify:engine` —— 本地自检，3 秒确认引擎链路通（不需账号）
2. `login --provider qwen` + `run --provider qwen --headed` —— 国产站无需代理，先跑通一条
3. `login --provider deepseek` + `run --provider deepseek --headed` —— 同国产，验证 `:has(path...)` 复制按钮
4. `login --provider gemini` + `run --provider gemini --headed` —— 验证信号 B 单点依赖
5. `login --provider chatgpt` / `claude` + `run ... --headed` —— 全验证收尾
6. `login --provider qianwen` + `run --provider qianwen --headed` —— 国内版双域名，注意 ≠ qwen
7. `login --provider yuanbao` + `run --provider yuanbao --headed` —— 元宝，验证 `[](@replace=N)` 占位符 strip

把每一步的「终端 MARKDOWN 输出 + 异常」发回，我据此精修（尤其 qwen 输入框、gemini/deepseek 信号 B 调参）。
