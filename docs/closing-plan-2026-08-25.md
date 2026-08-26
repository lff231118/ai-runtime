# AI Runtime 收尾实施方案（翠花第三轮验收 + 弹窗修复）

> 编写日期：2026-08-25
> 适用代码基线：`d9db531` + 崩溃修复 `7d24679`（P7b 已收口）
> 目的：把翠花第三轮验收的 P0/P1/P2 整改建议 + 刚才发现的「offscreen 弹窗」问题，落成一份可评审、可落地的实施方案。
> 评审人：Claude（此文件转交其评审后由开发者定夺；采纳与否以实证为准，不凭来源降权）

---

## 0. 结论与优先级

| 项 | 级别 | 阻塞收官？ | 状态 |
|---|---|---|---|
| 弹窗 / 静默运行（翠花分层复盘 + per-context 修复 + 默认值翻转） | P0（体验硬伤） | 否，但必须做 | **代码已全部落地本地（per-context 修复 + 默认值翻转一行），tsc 零错误，待重建 exe** |
| P0-1：重采 qwen 回复容器选择器 | P0 | **视 P0-2 验证结果**（见 §3 merge 顺序） | 待重采（可能免做） |
| P0-2：修 `waitForResponse` 的 DOM 门禁单点失效 | P0 | **是（防复发）** | **已落地本地（并行竞争 + 显式超时预算），tsc 零错误，待重建 exe 验证** |
| P1-1：deepseek 复制按钮误命中用户气泡 | P1 | 否（primary 网络兜底已兜住输出） | 待验证+顺手修 |
| P1-2：`/api/providers` status 语义定清楚 | P1 | 否 | 待文档澄清（含可选小改） |
| P2-1：`agent-integration-guide.md` 同步修正 | P2 | 否 | 待改文档 |

**一句话**：P0-1 + P0-2 + 弹窗/静默运行（含 P0-3 默认值翻转）做完即可收官；P1/P2 不阻塞，顺手做。

---

## 1. 弹窗 / 静默运行（翠花分层复盘 + 修复现状 + P0-3 设计整改）

### 1.1 翠花的分层根因复盘（已采纳其结论）

翠花自我复盘后把弹窗拆成两层，两层都成立：

- **第一层（调用方责任，翠花认）**：翠花三轮测试里所有浏览器调用都用 `curl ... -d '{}'`（空 body），**没传 `{"offscreen": true}`**。Core 日志白纸黑字：`control/start：浏览器已启动（offscreen=false）`。之后所有 `/run` 都在这个可见浏览器里跑，每开一个新对话弹一个窗口 → 5 个 provider 窗口全出来。这是翠花没按文档 §7 做。
- **第二层（设计/文档责任，需改）**：文档 §3.2 的 curl/Python 示例**从头到尾没提 `offscreen`**——照示例调的人（就是翠花）根本不知道有这参数，直到排错章节才看到。对一个"后台 Agent 调用"场景，**静默应该是默认行为，可见应该是显式 opt-in（调试时用）**。现状反了：默认 visible，静默要额外传参。

> 翠花还坦白一个**测试缺口**：他之前从没在 `offscreen=true` 状态下跑过五连测，无法回答"offscreen 是否只作用于浏览器实例启动那一刻、还是对每个新建 provider context 都持续生效"——这正是 P0-3 的核心疑问。

### 1.2 我的修复：已把 offscreen 从「实例级」升级成「context 级」（直接回答 P0-3 的 scope 疑问）

翠花担心的"新建 context 窗口跑回可见区"这个分支，**已经被我落地的修复堵死**。现状代码（`src/browser/BrowserManager.ts`）：

- `launch()` 记录 `this.offscreen = opts.offscreen === true`（L63）；
- `newContext()` 在 offscreen 开启时**包裹 `ctx.newPage`**：页面一建成就调用 `hideWindow(ctx)`，用 CDP `Browser.getWindowForTarget` + `Browser.setWindowBounds` 把该 context 的原生窗口立刻移到 `-32000,-32000`（L113-121）；
- 新增私有 `hideWindow(ctx)`：**带重试**（Claude Q4，2026-08-25）——`newPage` 刚建好时窗口句柄可能未就绪（`getWindowForTarget` 竞态失败），重试 2 次（120ms 退避）通常一次即过；全失败才静默放弃，不阻断执行/探测（L129-149）。

**机制含义**：无论后续创建几个 context（5 个 watcher + 每次 `/run` 的执行窗口），只要 `offscreen=true`，每个 context 的第一个页面一建成就被移出屏幕。**offscreen 现在同时覆盖实例级（launch 的 `--window-position`）和 context 级（CDP on every newPage）**。所以翠花 P0-3 的"若弹窗 → 查 offscreen 作用域：是实例级还是 context 级"——答案已确定为 **context 级**。

> 待真机验证：上述修复尚未经带屏机器实证（依赖 exe 重建 + 手动重启）。逻辑上成立，但 CDP `setWindowBounds` 在 Windows headed 下的可靠性需在翠花重跑时确认。

### 1.3 GUI 路径从未受影响（关键澄清）

`renderer.ts:300` 调 `postControl('/api/control/start', { offscreen: offscreenToggle.checked })`；`index.html:171` 该 checkbox **默认 `checked`**，且 `renderer.ts:324` 用 localStorage 持久化（默认非 false → 仍勾选）。**即 GUI 启动默认就是静默的**。翠花的弹窗纯属 agent 走 curl 空 body 那条 API 路径触发，与 GUI 无关。这也反向印证了分层结论的第一层。

### 1.4 P0-3 设计整改：翻转默认值 + 真机验证 + 文档补 offscreen

翠花的设计建议（认同，采纳）：

1. **翻转 `control/start` 的 offscreen 默认值**：Agent 调用场景默认静默。
   - **改动点（一行）**：`src/server/RuntimeHttpServer.ts:103` 由
     ```ts
     const offscreen = body.offscreen === true;   // 默认 false（可见）
     ```
     改为
     ```ts
     const offscreen = body.offscreen !== false;   // 默认 true（静默），仅显式传 false 才可见（调试）
     ```
   - **安全性核查**：所有内部 verify 脚本（`verify-step3-review.ts` / `verify-step4-login.ts`）都已显式传 `offscreen: true`，不受影响；GUI 也显式传值，不受影响。翻转只影响"空 body 调 API"的 agent 路径——正是翠花踩坑那条。零回归风险。
   - **语义**：调试要看浏览器时，agent 显式传 `{"offscreen": false}`。
   - **⚠️ 行为变更披露（Claude Q5，必做）**：`agent-integration-guide.md` 已在 `7d24679` 发布，其 §3.2 curl/Python 示例均为空 body（当时默认可见）。本次翻转是**一次未声明的行为破坏性变更**——同样的空 body 示例，行为从"可见"变成"静默"。**须在 commit message 与文档同步显式标注**：① 这是行为变更（非新增能力）；② 生效 commit / 版本号；③ 受影响的是"默认 offscreen 从 false→true"，调用方如需可见须显式传 `{"offscreen": false}`。`"零回归风险"` 措辞不能掩盖"文档已发布、默认值曾是 false"这一事实（详见 §6 第 7 项）。

2. **真机验证（依赖 exe 重建 + 手动重启）**：传 `{"offscreen": true}`（或空 body，翻转后默认即静默）→ 连续跑 5 个 provider 的 `/run` → 确认全程无窗口弹出。若仍弹 → 回头查 CDP 可靠性（见 1.2 待验证）。

3. **文档补 offscreen（P2-1 同步）**：`agent-integration-guide.md` §3.2 示例**显式标注 offscreen 默认静默**，并给出"调试需可见时传 `{"offscreen": false}`"；§7 说明 offscreen 覆盖所有 per-context 窗口。

### 1.5 为什么不影响登录窗口

`login()` 用**独立的** `BrowserManager`（`launch({ headless: false, stealth })`，不带 offscreen），手动登录窗口保持可见——正确且必须。翻转默认值只改 `RuntimeHttpServer` 里 Core 浏览器的 offscreen，不波及登录流程。

### 1.6 待办与下一步

- 非阻塞遗留：仍为 headed，Windows 任务栏/虚拟桌面仍可见条目（要彻底消失只能 headless，但 claude/chatgpt 反爬失效，故不取）。
- 落地顺序：`tsc` 零错误（已通过）→ 提交（`BrowserManager.ts` 修复 + `RuntimeHttpServer.ts` 默认值翻转，可同 commit）→ 重建 exe（`export NODE_OPTIONS=""` 关 shim）→ 手动双击新 exe 重启 → 翠花重跑验证窗口不再弹出。

---

## 2. P0-1：重采 qwen 回复容器选择器

> **Claude 的 merge 顺序建议（已采纳，2026-08-25）**：P0-1 与 P0-2 有依赖——qwen 本就是 `captureMode: 'primary'`（架构初衷即"网络层权威、DOM 选择器仅 fallback"）。**先做 P0-2**，重建验证后以 **qwen 当天然测试用例**：若 P0-2 生效后 qwen 不需动 `qwen.ts` 就恢复正常（只要 `QWEN_PROTOCOL` 本身没变），说明诊断正确，且**省一趟"带屏+已登录+代理"的重采流程**；若 P0-2 后 qwen 仍失败，才说明协议也可能随页面改版一起坏（§2 实施方案第 3 步已预留检查点），此时才需做 P0-1。两 P0 可能合并成一次验证。→ 故本项状态变为"**视 P0-2 验证结果，可能免做**"。

### 证据（翠花三轮实测）
- `POST /api/providers/qwen/run` 稳定失败 3/3，错误：
  ```
  {"ok":false,"code":"RUN_FAILED","message":"waitForResponse: 60 秒内未出现回复容器
  （.qwen-chat-message-assistant .custom-qwen-markdown）。...","provider":"qwen"}
  ```
- 用户截图确认 qwen **消息已发出、AI 有回复** → 抓取层失败，非发送失败。
- qwen 已改版（左侧导航变「新建对话/搜索对话/社区/Coder」）。
- `qwen.ts` 的 `responseContainerSelector` 注释自述 **2026-07-31** 采集，25 天前；日志对比：chatgpt/claude/deepseek/gemini 都有「回复容器已出现」，唯独 qwen 没有。

### 现状定位（源码实读）
- `src/providers/qwen.ts`：
  - L41 `responseContainerSelector: '.qwen-chat-message-assistant .custom-qwen-markdown'`（过时）
  - L39 `copyButtonSelector: '.response-message-footer [aria-label="复制"]'`
  - L43 `protocol: QWEN_PROTOCOL`，L45 `captureMode: 'primary'`
- 重采入口：`src/debug/inspect.ts`（`npm run inspect -- --provider qwen`）——**只打印选择器，不自动回填**，需人工读输出回填 `qwen.ts`。

### 实施方案
1. 在**带屏 + 已登录 qwen + 代理可用**的机器跑 `npm run inspect -- --provider qwen`（headed 可见浏览器，需人工已登录态）。
2. 逐项比对 inspect 输出的「TOP 回复容器候选」「复制按钮(含限定父级)」与现有选择器，更新 `qwen.ts` 的 `responseContainerSelector`（必要时 `copyButtonSelector` / `inputSelector` / `sendButtonSelector`）。
3. **顺手确认 QWEN_PROTOCOL**（`/api/v2/chat/completions` SSE）在新版 qwen 是否仍命中：看 inspect / 抓包日志里 `网络 len` 是否非 0；若协议也改了，去 `src/network/protocols.ts` 同步重采 `QWEN_PROTOCOL` 的 `url`/`pathname`/`match`。
4. 改完本地 `tsx` 实跑一次 qwen `/run`，验证日志出现「回复容器已出现」、`RUN_FAILED` 不再出现。

### 验收
- 翠花跑 qwen 定向 + 全量回归。

---

## 3. P0-2：修 `waitForResponse` 的 DOM 门禁单点失效（防复发）

### 根因（源码实读 `src/providers/BaseWebChatAdapter.ts` `waitForResponse` L238-340）
- **L248-260**：`responseContainerSelector` 存在时，`page.waitForSelector(...)` 是**硬前置**，60s 未出现即 `throw RUN_FAILED`。
- **L268-283**：信号 C（网络捕获）在门禁**之后**执行；但注释 L262 写「信号 C（最高优先级）」——**实现与注释自相矛盾**。
- 后果：qwen 是 `primary`（网络权威），但 DOM 选择器过时 → 门禁先 `throw`，网络通道根本没机会兜底 → provider 直接废。**DOM 单点失效 = 任意 provider 改版都会再炸。**

### 实施方案（推荐：信号 C 前置 + 并行竞争）
重构 `waitForResponse` 的顺序与判定：

1. 当 `opts.useSignalC && this.netListener`（网络捕获激活）时：
   - **DOM 容器门禁与信号 C 并行跑**（并发 Promise）：
     - DOM 门禁仍 `waitForSelector`，但**捕获异常不立即 throw**，只记 `domResult: 'ok' | 'failed'`；
     - 信号 C 按现有逻辑：`waitMatched(SIGNAL_C_PROBE_MS)` → 若命中 `waitCompleteText(remaining)`。
   - **判定**：
     - 若网络拿到完整正文（`netHit`）→ 直接 `return`（信号 C 提前放行，**绕过 DOM 门禁**）；
     - 若网络未命中 → 回落到 DOM 门禁结果：DOM 仍 `failed` 才 `throw`（与旧行为一致，但已给网络充分机会）；DOM `ok` 则继续走信号 A/B（现有逻辑不变）。
2. 当网络未激活（`off` / 无协议）时：**保持现有硬门禁行为**，不引入回归。

**关键细节 / 取舍**：
- 信号 C 的 `waitMatched` 探测窗 `SIGNAL_C_PROBE_MS=10s` 偏短；对首 token 慢的 provider，可在「DOM failed」分支**补一段较长网络等待**（例如直到 `min(timeout, 60_000)`），避免「协议其实还通但首 token 晚到」被漏判。倾向：**保留 10s 快路径（网络早命中即秒回），DOM failed 分支补长等待**。
- `captureAnswer` 内的 `awaitNetworkCapture` 会 `detach` 监听；`waitForResponse` 在 `captureAnswer` **之前**执行，监听仍存活，可在 `waitForResponse` 内安全读取网络结果，互不冲突。

### 实际落地（2026-08-25，已写代码，tsc 零错误）

把 `waitForResponse` 重写为并行竞争结构（替代旧的"DOM 硬门禁在前、信号 C 在后"）：

- 同时启动 `domPromise`（`waitForSelector` 超时 `resolve(false)` 而非 throw，防挂起泄漏）与 `netPromise`（探测窗命中 → `waitCompleteText(remaining)` → `true`，`.catch(()=>false)` 保证绝不 reject）。
- `Promise.race` 取先出结果者：
  - 网络早命中 → 立即 `return`（保留旧快路径延迟，跳过 A/B）；
  - 否则补等另一方：**复用 `netPromise` 已计算（或仍在等待）的结论，不二次调用监听**——若网络命中则 `return`，若 DOM 通过则继续走信号 A/B，若两者皆失败则 `throw`（错误文案区分"DOM 未出现 + 网络也未命中"，便于排查）。
- 无网络监听（shadow/off）时保留旧硬门禁分支，零回归。

**超时预算算式（回应 Claude Q1，对应 `end-to-end-runbook.md` §2「信号 B 兜底最长 90s」）**：
- `containerGateMs = min(timeout, 60_000)`（DOM 门禁上限，不变）；
- `netPromise` 内部 `waitCompleteText(remaining)` 的 `remaining = min(SIGNAL_C_MAX_MS, timeout - 已耗时)` → **网络等待上限即 `timeout` 剩余预算，不引入任何超出既有信封的新等待**；
- 信号 B 内部硬超时 `min(timeout, 90_000)` **保持不变**（90s 约定未动）；
- **最坏 wall-clock 仍被 `timeout`（默认 180s）信封约束**，与旧逻辑一致，绝不悄悄突破 90s 惯例——因为 DOM 失败时补的网络等待，正是信号 C 本就会占用的同一窗口，而非叠加。
- `Signal_C_PROBE_MS=10s` 快路径：`domPromise` 与 `netPromise` 并行竞速，网络早命中即秒回；DOM 先过则正常走 A/B（旧行为），不退化延迟。

### 验收
- **防复发核心证据**：构造一个「DOM 选择器故意失效但协议仍通」的 provider 配置跑 `/run`，断言能返回网络正文而非 `RUN_FAILED`。
- 翠花全量回归：5 provider 全跑通；任一 provider 选择器失效不再硬废。

---

## 4. P1-1：deepseek 复制按钮误命中用户气泡（验证 + 顺手修）

### 证据（翠花日志）
- `剪贴板主路径命中，长度=9` + `[capture] 选择器 len=9 网络 len=1054 相似度=0.1%`
- 9 字符 = 提示词「俄乌战争最新动态？」长度 → `ResponseExtractor` 的 `copyButtonSelector` `.last()` 命中了**用户气泡**的复制按钮。

### 现状定位（源码实读）
- `src/providers/deepseek.ts` L29：`copyButtonSelector: 'div[role="button"]:has(path[d^="M6.14929 4.02032"])'`；注释称「页面上 2 个同款按钮（用户+助手），靠 `.last()` 命中助手侧」。
- `src/extractor/ResponseExtractor.ts` L43：`const btn = page.locator(opts.copyButtonSelector).last();`
- deepseek `captureMode: 'primary'` → 网络通道（1054）已兜住，**最终输出完整**，故此误命中当前不污染结果，是 latent bug。

### 实施方案
1. **先复现/确认**：跑 deepseek `/run` 开 `AIRUNTIME_DEBUG=1`，看 extract 日志是否 `剪贴板主路径命中，长度=9`（=提示词长度）。
2. **重采 deepseek DOM**（inspect / probe）：确认复制按钮相对助手回复容器的**真实结构**——是兄弟还是子级？当前注释「与回复容器是兄弟，无法用父级限定」须以新版 DOM 为准。
3. **修法（依真实结构选一）**：
   - 若复制按钮可锚定到助手消息块 → 改用**范围限定 locator**，而非全局 `.last()`。例如 hover 最后助手容器后，在该容器所在消息块范围内取复制按钮；或 `:has()` 组合。
   - 最稳兜底：在「复制按钮中，其所在消息块包含助手正文」的候选里取，而非无脑 `.last()`。
4. **验证**：extract 日志 `剪贴板主路径命中，长度` 应 ≈ 助手回复长度（数百~千位），不再是 9；相似度应 >90%（与网络对照）。

---

## 5. P1-2：`/api/providers` status 语义定清楚

### 现状（源码实读 `src/server/RuntimeHttpServer.ts` `aggregateStatus` L318-331）
- 文件不存在 → `never_logged_in`
- `live === 'offline'`（watcher 探测明确跳登录页）→ `expired`
- 其余（含 `live` 为 `undefined`/未探测/`unknown`）→ 乐观 `online`

### 问题（翠花实测）
- **gemini 曾报 `expired` 但实测能完整返回**：watcher 探测偶发跳登录页 → 误 `expired`（保守误判）。
- **qwen 曾报 `online` 但 `RUN_FAILED`**：探测未完/乐观 `online` 掩盖了失效（过度乐观）。

### 实施方案
1. **代码层（可选小改）**：区分「尚未探测」与「探测 online」——引入第 4 态 `pending`/`unknown`，watcher 未探测前返回 `unknown` 而非乐观 `online`，消除「假 online」。
   - ⚠️ 取舍：动枚举会影响 agent 既有判断（agent-integration-guide §5 已列三态）。**倾向：不改枚举，靠文档澄清 + 调用方以 `/run` 的 `ok:false` 为准**，除非评审认为乐观 online 必须消除。
2. **文档层（必做）**：在 `aggregateStatus` 注释 + `agent-integration-guide §5` 明确：
   - status 三态语义与判定依据；
   - 「有效期」实际是 **watcher 实时探测**（可能误判），**并非真查 token 过期**；
   - `expired` = 有 session 文件但探测跳转登录页（可能失效，`/run` 会尝试恢复，未必真废）；
   - 调用方**务必处理 `/run` 的 `ok:false`**，不要盲信 `online`。
   - **自我纠正机制（Claude Q3，必写）**：崩溃修复 `7d24679` 已让 `/run` 失败不再崩进程，且 `SESSION_INVALID` 会主动把 provider 标 `offline`。故"假 online"的**下一次**调用大概率会自我纠正——残余风险比修复前小一个量级。文档须写清"online 是乐观态，但失败会很快反映出来"，而非仅警告"别信 online"。

---

## 6. P2-1：`agent-integration-guide.md` 同步修正（6 处）

> 核对基线：HEAD `7d24679`（文档头写 `d9db531`，本次收尾后建议同步更新头）。

逐条对应翠花建议：

1. **§3.2 curl 示例（L75-79）**：Windows 命令行内联中文会乱码（实测模型收到「乱码」提示）。改为 `--data-binary @body.json`（`body.json` 注明 **UTF-8 无 BOM**），或明确「Windows 用户建议用 §3.2 的 Python 示例」。
2. **§8 错误表（L159-172）**：业务错误统一 **HTTP 200 + `body.ok:false` + `code`/`message`**（实测未知 provider 返回 `{"ok":false,"code":"RUN_FAILED","message":"Unknown provider..."}`，非 404/500）。
   - 补/强化 `RUN_FAILED` 行：涵盖「未知 provider 等运行期错误」；
   - 明确「**判断成败看 `body.ok`，不是 HTTP 码**」；
   - 澄清 `404` 仅是路由/方法拼错这类非法请求，**不是业务失败**。
3. **§7 日志路径（L155）**：核对——当前 HEAD 已写为 `release/win-unpacked/resources/app/data/debug/core-stdio.log`（已含 `resources/app` 一层 + 注释「文档之前少写了一层」）。**若已正确则此项 no-op**，仅确认。
4. **§5 `/api/providers`（L128）**：补 status **全部取值**：`online` / `never_logged_in` / `expired`（若 P1-2 引入第 4 态则一同列出）。
5. **补 captureMode 语义**：在 §5 或新增小节说明 `primary`=网络为权威提取源、`shadow`=选择器为主、`off`=关闭；现状 **4 primary（chatgpt/claude/deepseek/qwen）+ 1 shadow（gemini）**。
6. **§7 gemini 描述（L151/L170）**：更新为「4 primary + 1 shadow（gemini）」；明确「gemini 偶发 429 符合预期，**调用方建议对每个 provider 加一次重试**」。

**额外（由弹窗修复带来）**：§7 L154「可见窗口」改为说明 offscreen 下**所有 provider 的 watcher/执行窗口**都会被移出屏幕（非单一窗口），任务栏可能仍可见。

---

## 7. 整体验收与提交节奏（review-first）

- **提交粒度**：弹窗修复 / P0-1 / P0-2 各独立 commit（或 P0 合并）；P1/P2 顺手。
- **每次提交前**：`git diff` 过目 + `tsc --noEmit` 零错误 + 真机复测（带屏机器、5 provider 登录态、代理就绪）。
- **重建 exe**：用 `export NODE_OPTIONS=""`（关 safe-delete shim，否则批量同构卡死）；重建后**手动双击启动**（agent 隔离会话起不了 GUI）。
- **最终验收（翠花跑）**：qwen 定向 + 全量回归 + 弹窗不再弹出。

---

## 8. 给 Claude 评审的开放问题（已全部据 §9 评审结论拍板）

1. **P0-2 超时预算**：已用代码算式回答——wall-clock 封顶 `timeout`（默认 180s），netPromise 上限 = 剩余预算，信号 B 封顶 `min(timeout,90_000)` 不变，**未突破 runbook 90s 惯例**。
2. **P1-1 复制按钮限定写法**：延迟到真机 inspect 后定（与 merge-order 一致）。
3. **P1-2 第 4 态 `unknown`**：不改枚举，靠 §5 文档澄清 + 自我纠正机制。
4. **弹窗 CDP 可靠性**：代码已加 3×120ms 重试兜底竞态；真机可靠性交翠花复测确认。
5. **P0-3 默认值翻转**：已落地（`body.offscreen !== false`），代码注释标注为行为变更。

---

## 9. 评审结论（翠花 + Claude 双通过，2026-08-25）

### 9.1 两份评审均通过，无打回项

- **翠花（源码验证派）**：逐条核对方案自评的「已落地/待改/待重采」全部属实——`BrowserManager` per-context 修复真实存在（`hideWindow`+`setWindowBounds`+`newContext` 包裹 `newPage`），`RuntimeHttpServer` L103 默认值翻转当时确实未改（现已补），`qwen.ts` L41 旧选择器属实，日志路径已修正属实。
- **Claude**：方案质量高、态度诚实（分层复盘不甩锅）；5 个开放问题逐一给意见，核心两条 refinement（P0-2 超时预算写死、默认值翻转诚实标注为行为变更）已采纳并落地。

### 9.2 关键决策：P0-1 / P0-2 合并验证（Claude 建议，采纳）

**原方案**把 P0-1（重采 qwen 选择器）和 P0-2（信号 C 前置）并列两个 P0、各自独立走一遍。

**新决策**：先做 P0-2，重建后**直接拿 qwen 当天然测试用例**：
- 若 P0-2 生效后 qwen 不需动 `qwen.ts` 就恢复正常 → 诊断完全正确，且**省掉一趟「带屏+已登录+代理」的重采流程**，P0-1 判为 no-op；
- 若 P0-2 生效后 qwen 仍失败 → 说明 `QWEN_PROTOCOL` 可能随页面改版一起坏了（方案 §2 已预留该检查点），此时才动 P0-1 重采。

**理由**：qwen 本就是 `captureMode: primary`（网络层为权威、DOM 选择器仅 fallback），P0-2 让信号 C 能绕过失效的 DOM 门禁，架构上 qwen 极可能自愈。两个 P0 可能合并成一次验证。

### 9.3 开放问题拍板（对应 §8）

| # | 问题 | 拍板 | 落地情况 |
|---|---|---|---|
| 1 | P0-2 超时预算 | 不突破 `timeout` 信封；复用信号 C 已占预算，不新增等待；信号 B `min(timeout,90_000)` 不变 | ✅ 代码已按此实现 |
| 2 | P1-1 写法 | 等重采后真实 DOM 再定（与 merge-order 一致） | ⏸ 待 P0-2 验证后 |
| 3 | 第 4 态 | 不改枚举；文档写死「status 非权威，以 `/run` 的 `ok:false` 为准」+ 自我纠正机制 | ✅ §5 已写 |
| 4 | CDP 可靠性 | Windows headed 标准做法，可靠；补 3×120ms 重试兜底句柄竞态 | ✅ 代码已加 |
| 5 | 默认值翻转 | 认同；并诚实标注为行为变更（代码注释 + 提交信息 + §6 文档更新） | ✅ 代码已改 |

### 9.4 更新后的实施顺序（替代 §7 原提交粒度）

```
1. 提交：P0-2（DOM/信号C 并行）+ 弹窗 per-context 隐藏 + Q4 重试 + Q5 默认值翻转（+ 本方案文档）
2. 重建 exe（export NODE_OPTIONS="" 关 shim）
3. 用户手动双击启动新 exe → 登录 provider
4. 翠花复测：
   a. 空 body control/start → 默认静默（Q5 生效）
   b. 五连测全程无窗口弹出（per-context 修复生效）
   c. 显式 {"offscreen": false} → 可见（调试路径未被误伤）
   d. 【关键】qwen 定向复测：验证 P0-2 是否让其自愈（决定 P0-1 是否还需做）
   e. 全量回归（P0-2 防复发：构造 DOM 失效但协议通的场景断言走网络）
   f. 登录窗口仍可见（§1.5）
5. 若 qwen 自愈 → P0-1 判 no-op，收官；若仍失败 → 触发 P0-1 重采 + 二次重建验证
```

> 注：本方案文档 `docs/closing-plan-2026-08-25.md` 随首提交一并入库，作为收尾决策记录。

### 9.5 超时预算复核（翠花六连测后 Claude 复判，2026-08-26）

**触发**：翠花 §9.4 复测 d 项 qwen 定向 **98.5s** 返回完整 1689 字，自愈成功；但 Claude 指出 98.5s 已突破 runbook §2 的「90s 兜底」约定，担心「DOM 60s + 网络补充等待」顺序叠加，要求贴真实 diff 核对超时预算、并同步文档。

**实证结论（贴 `git show a1b40de` 真实代码核对）**：
1. **并行非顺序**：DOM 门禁（`waitForSelector` 60s）与信号 C（`netPromise`）是 `Promise.race` 并行竞争，60s DOM 门禁被**重叠**（不叠加）。98.5s = **网络补全时间本身**（qwen 慢速生成 1689 字），并非「60s + 38.5s 顺序叠加」。Claude 的叠加假设不成立。
2. **已有硬上限但边界不紧**：`SIGNAL_C_MAX_MS=120_000` 约束网络补全等待；但 `remaining = min(120s, timeout-elapsed)` 在「探测窗末（~10s）才命中」的 pathological 情形下最坏 ≈**130s**，且 runbook 仍写 90s（stale，会造成调用方按 90s 设客户端超时 → 假阴性）。

**整改（本次新增，对应 commit 待提交）**：
- **代码**：新增 `WAIT_RESPONSE_HARD_CAP_MS = 120_000`，`remaining` 改为从 `start` 起算 `max(0, min(timeout, 120s) - elapsed)`，保证 `waitForResponse` 整体 wall-clock **≤ 120s**（消除 ≈130s 边界）；qwen 实测 98.5s < 120s，留足余量，不回归。
- **文档同步**（Claude 明确要求）：
  - `end-to-end-runbook.md` §2（line 73）：旧「整体 90s」收敛为 **primary=120s / shadow(gemini)=90s**，并注明 qwen ~98.5s 合法、调用方客户端超时须 ≥120s；
  - `end-to-end-runbook.md` troubleshooting（line 100）：「卡住到 90s」标注仅适用于 shadow/信号 B 路径；
  - `agent-integration-guide.md`：补「服务端 `/run` 等待硬上限 120s（primary）」说明 + qwen ~100s 合法；**可见窗口**一节标注 `offscreen` 默认翻转的**行为变更**（回应 Q5）。

**判定**：Claude 两个要求（显式硬上限 + 文档同步）均已满足；P0 全部关闭、可收官的结论成立。剩 P1-1/P1-2/P2-1 不阻塞，顺手做。
