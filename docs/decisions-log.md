# AI Runtime v2.0 — 决策日志（Decisions Log）

> 记录关键架构/修复决策、被推翻的假设、已知局限。按模块/时间整理，便于日后排查时直接翻对应条目。
> 架构细节（ProtocolConfig、Signal C 机制、5 个 provider 的 protocol 差异）见 `网络层监听方案改动提案-修订v2.md`，本文不重复——只记"为什么这么选"和"曾经错在哪"。

---

## 1. Provider capture mode（primary / shadow）

| Provider | 当前模式 | 说明 |
|---|---|---|
| deepseek / qwen / chatgpt | `primary` | Phase 1 起即 primary |
| claude | `primary` | shadow → **2026-08-05 翻 primary**（三方认可：Claude / 翠花 / 用户） |
| qianwen | `primary` | 2026-08-29 经日内一次反转后确认翻 primary（多样本 6 条 = 2 短 + 2 中 + 2 长，最长 ~1600 字，纯文字内容完整；差异仅 markdown 水平线渲染 `---` vs `* * *` / 文档卡片 artifact / 换行格式；文档附件属已知绕过坑，见 §14.1） |
| yuanbao | `primary` | 2026-08-29 翻 primary（7 样本 = 2 短 + 2 中 + 2 长 + 1 超长 1500 字；纯文字逐字符相等；`[](@replace=N)` 经 postProcess 7/7 零残留；长输出 UI 视频卡片不在文本流，见 §14.2） |
| gemini | `shadow`（明确跳过） | Google 网络风控不确定性，不阻塞项目进程 |

- **决策原则**：`captureMode` 显式写在各 provider 的 `CONFIG` 里；不设则回落全局默认 `shadow`（`BaseWebChatAdapter.ts`）。
- **gemini 跳过的理由**：历史撞过 429 / `ERR_CONNECTION_CLOSED`，属出口 IP 信誉问题、非代码缺陷。为其卡住整个项目进程不划算，待风控稳定再评估。

---

## 2. claude CP1252 双重编码 → `decodeBodyBuffer` 修复

- **根因**：claude 的 `text/event-stream` 缺/错 charset → CDP 在 materialize `response.body()` 时把干净 UTF-8 字节按 Latin-1/CP1252 读一遍再 UTF-8 重编码（双重编码）。
- **修复**：`src/network/encoding.ts` 的 `decodeBodyBuffer`（**B 类模式匹配式反向还原**）——检测到双重编码特征时按 CP1252 还原原始字节再 UTF-8 解读；对干净输入是恒等变换、零副作用。`ResponseListener` 唯一解码点接入。
- **验证**：4 个全新提示词 primary 复测（2 短 2 长，长回复跨多 SSE chunk）`netText` 全净，零 `â€` 类 mojibake。
- **⚠️ 已知局限（留痕）**：修复机制是启发式，非确定性解码。安全阀门 = "含 CJK 才采纳还原"。→ 纯非 CJK 场景（日语假名 / 韩语 / 带重音欧语）若触发 CDP charset 误判，会静默放过一次乱码。claude 当前主要中文对话，发生概率低；但**下次遇非中文乱码回复，应首先想到这里**，而不是从头排查。

---

## 3. 被推翻的假设（排查时踩过的坑，留痕防再犯）

### 3.1 "4012 = 存储层截断"
- **原假设**：claude `netTextLen` 多次出现 4012，与某 store 长度一致 → 存储截断。
- **真相**：4012 是 debug 脚本 `test-dual-track.ts:259` 的 `cap()`（4000 + `…[truncated]`）产物，**非生产问题**。生产 `netText` 未截断（同次 `netTextLen` 6745 / 6077）。
- **教训**：表面数字巧合不等于因果。评审/排查建议先核对实际数据/代码，不盲从。

### 3.2 "代理污染（AIRUNTIME_PROXY）导致乱码"
- **原假设**：代理 `http://127.0.0.1:7897` 损害了响应字节，去掉代理重跑即可验证。
- **真相**：跨 provider（deepseek / qwen / chatgpt）同代理、同 CDP 路径、`netText` 全干净 → 代理若损应无差别污染，证伪。乱码是 claude 专属、发生在 `response.body()` 上游（CDP charset 怪癖）。
- **教训**：跨对照组证据能快速证伪"全局污染"类假说。代理在大陆是必需通道，去掉是死路。

### 3.3 "qwen 协议漂移" 判定（08-27 判，08-28 用对照组推翻）

- **原假设（2026-08-27）**：18s 低阈值下 qwen `matchedCount=0`、网络未在 18s 内匹配到 → 判"协议漂移"（host / pathname / 选择器全过期），并据此 green-light 了 `probe-protocol.ts` 协议侦察任务。
- **真相（2026-08-28，120s 对照组实测证伪）**：同一 qwen 在默认 120s 阈值下 `matchedCount=0→1`（**66.6s 才匹配到**）、`netText=present len=2027 complete=true`、内容自然收尾。说明 qwen 协议**没有漂移**——根因是响应慢（~67s）超过了 18s 低阈值窗口，不是端点变了。18s 下 `matchedCount=0` 仅是"窗口太短没追上"，并非"端点失效"。
- **结论与撤销**：qwen 协议漂移判定**撤销**；原 green-light 的 qwen 协议侦察任务（`probe-protocol.ts` runbook，`docs/groupA-test-matrix.md` §9）**撤销、无需执行**。qwen 回归与各 primary provider 一致的栏 A + 低阈值/对照观测。
- **教训（方法论，见 §6）**："低阈值下网络未匹配" 本身不能单独作为"协议漂移"证据，必须有更长/默认阈值的对照组排除"响应慢"这个更简单的解释。

---

## 4. chatgpt 已知局限（同类留痕）

- **机器键守卫白名单**：靠键名白名单判断，换键名静默失效（已知、非阻塞）。
- **`similarity` 偏低是度量口径问题**：`selText` 含自发配图 + chrome 噪声，非 `netText` 质量。

---

## 5. P5 GUI 进程模型决策（2026-08-05 讨论）

- **Core 独立 Node 进程**，GUI 与 CLI 是对等客户端（**不寄宿 Electron**）。
- **传输**：`localhost HTTP + SSE`。Core 暴露 REST + 日志/状态流；GUI / CLI 都是 HTTP 客户端，curl 可调试。Electron 原生 `ipcMain` 不适用（Core 非 Electron 内部模块）。
- **拉起方式：(c) 混合**——
  - GUI 启动 spawn Core 为子进程（默认路径，最简单）；
  - 同时留 `airuntime serve` 独立常驻口子；
  - CLI 优先连常驻、连不上降级冷启动（= 当前行为，零风险）。
- **暂不做 (b) 跨平台常驻服务**（Windows 服务 / macOS launchd / Linux systemd）——隐性成本被低估，且"GUI 关后 CLI 仍能连常驻"需求**未经验证**。等真需要再升级。
- **`login()` 自开 `BrowserManager` 的不一致**：常驻模型下改为复用常驻 `this.browser` 开 headed context，顺手并掉（低风险、改动清楚）。
- **Core 常驻服务 API 表面（契约草案）**：REST（`/api/health`、`/api/providers`、`/api/providers/:name/login`、`/api/control/start|stop`、`/api/settings` GET/PUT）+ SSE（`/api/stream/status` 在线状态变化、`/api/stream/logs` 日志流）。GUI 消费除 run 外全部接口。
- **`/api/providers/:name/run` 调用方只有 CLI，不是 GUI**（对齐 plan §2.1「GUI 管理 / CLI 调用」+ §2.3「不做手动调用入口」）。该接口意义 = 让 CLI 从"本地 new Core 冷启动"改为"HTTP 打常驻 Core"，达成避免每次冷启动的目标；底层复用同一 `RuntimeCore.run()`，CLI 保留连不上 Core 时降级冷启动（同一方法，无重复实现）。
- **`run` 不做 job-id / progress SSE / cancel**（回应"要不要加 execution 进度/取消"）：GUI 不触发 run → 需求方只剩 CLI，而 CLI 当前就是阻塞等结果（同今日行为），无人提出"取消正在跑的 execution"需求。为未验证的 GUI 式进度条+取消按钮先建基础设施 = 与 (b) 同类坑，不做。
- **鉴权**：绑定 `127.0.0.1`、单机单用户，**暂不鉴权**；风险提示——本机其他进程理论上可打到接口（含 `/run`、`/login`），未来若支持远程访问须重新评估。

**为什么是 (c) 而非 (b)**：plan 文档写了"常驻服务"，但该能力是否真被需要尚未验证（当前实际用法是经 work buddy / 翠花操作，不是终端用户天天开关 GUI、指望 CLI 在 GUI 关闭后秒连常驻）。为未验证场景直接上最重实现，与"先查 chatgpt patch 结构、后来发现该走场景限定"是同类教训。

---

## 6. 贯穿的方法论纪律

- **先读代码 / 真机验证事实，再设计**：读 `RuntimeCore` 确认"每次 CLI `new` 实例、跑完即焚"后，才避免凭空假设"常驻服务已存在"、在 P5 设计阶段凭文档想当然。
- **先做能验证的最小可行版本，真机跑通再往上加**：(c) 的降级路径即此思路。
- **评审建议（含 Claude / 翠花）按证据视角采纳，不来源降权**；不采纳须给理由反驳。
- **加外层包装时不顺手重构内层核心**：P6 给 `RuntimeCore` 包 HTTP 时只加薄包装、不动核心逻辑（start/stop/run/login/watchSession 保持现状）；发现内核硬伤先记 decisions-log 单独立项，不夹带在包装 PR 里（2026-08-06 对齐）。
- **日志时间戳是 UTC（带 Z），读日志务必 +8h（2026-08-26 校准）**：`gui-events.log` 与 `core-stdio.log` 的时间字段均为 UTC（ISO 带 `Z`）。分析日志先 +8h 换算成北京时间再与用户截图/本地时间对线，否则会制造「时间对不上」的假矛盾（踩坑实录与留痕位置见 §12）。
- **"低阈值下网络未匹配" 不能单独作"协议漂移"证据（2026-08-28 提炼，见 §3.3）**：单看 18s 低阈值下 qwen `matchedCount=0` 曾误判为协议端点漂移；用 120s 默认阈值对照组（66.6s 匹配到、`netText=2027` 完整）一键证伪。与"跨 provider 对照能快速证伪全局性假说"（§3.2）同源：先用"更简单解释（响应慢）"的对照组排除，再谈端点变化。后人遇"某 provider 低阈值网络抓不到"先加默认阈值对照组，别急着判漂移。

- **提交前必须重新全量核对暂存区，不靠记忆判断文件归属（2026-08-28 提炼）**：多轮迭代 + 多次临时还原（如 §10 safe-delete 误删、git restore 落不了盘）之后，工作树状态常比预期混乱。提交前停下、用 `git diff HEAD` 全量核对每个文件的改动面与归属，确认"看起来不在计划内"的文件（如本次 `RuntimeCore.ts`/`base.ts`/`agent-integration-guide.md` 实为 `truncated` 透传链路一部分）确实合法，再决定落哪组 commit。
- **"work buddy 复述 ≠ 真实代码"（2026-08-28 提炼，与上条配对）**：无论对话里把计划/改动复述得多清楚，最终落盘的必须是 `git diff` / 实际代码，不是记忆或摘要。提交前以 `git diff HEAD` 为唯一事实源——这条已被本次"暂存区比预期混乱、逐一读 diff 确认归属"的实际操作证明有效。

- **配置值/常量不能凭对代码结构的印象脑补，必须逐一 grep 源码核实（2026-08-31 提炼，与上两条同源）**：本次 qianwen session-expired 排查里，风险对比表填了"claude/chatgpt/deepseek/qwen 默认 readyDelayMs=1500ms"，依据是 `BaseWebChatAdapter.ts` 里的 `?? 1500` fallback 默认值——但未逐家 provider 文件核实，实际 7 家**全部**显式写死 `2000`，没有一家真正落到该默认值。同一份排查还把已确认"不被 `checkSessionValid` 消费"的 `loginUrl` 字段拿来当风险分级依据，前后自相矛盾。教训：**任何写进对比表 / 决策依据的配置值，必须逐个文件源码核实**——代码里"设有默认值"不代表任何实例真的在用它。与本节前两条"不靠记忆判断文件归属""复述 ≠ 真实代码"同源：都是用记忆 / 印象代替实际读源码。

---

## 7. claude 常驻浏览器必须 headed（headless 下不渲染输入框）

- **现象（2026-08-06 headed 真机验证发现）**：`/api/control/start` 默认 `core.start()`（headless）后，claude run 在 `openNewChat` / 输入阶段的 `page.waitForSelector('div[contenteditable="true"]')` 上 30s 超时（`BaseWebChatAdapter.ts:93`）；同路径 deepseek run 却正常返回干净中文。
- **根因**：claude.ai 在 headless 模式下不渲染可编辑输入框（反爬策略），selector 永不成立 → 超时。deepseek 反爬较弱，headless 也能渲染（→ 非全 provider 共性问题）。
- **修复**：HTTP 层 `control/start` 固定 `core.start({ headless: false })`（见 `RuntimeHttpServer.ts:94`）。本地桌面 runtime 接受常驻可见浏览器窗口。
- **验证**：headed 下 claude run 返回干净中文 markdown（无 mojibake）；`test-dual-track.ts:357` 即 `{headless:false, stealth:true}` 路径，与此一致。
- **对照**：headless 仍可服务于非浏览器型 / 弱反爬 provider 的 CLI 冷启动；但常驻 Core 的 start 端点一律 headed，避免 claude 类强反爬站点超时。

---

## 8. 端口策略收口：固定 8787 + 单实例复用（2026-08-06 拍板）

- **结论**：常驻 HTTP 服务端口**固定 `127.0.0.1:8787`**（与现有 `DEFAULT_PORT` 一致，写死，不用随机端口）。解析序保持 CLI `--port` > env `AIRUNTIME_HTTP_PORT` > 8787。
- **理由（非新论证，连着本线已验证逻辑）**：① CLI 改造 `fb4031e` 三步真机验证全程基于写死的 8787 跑通；改随机端口=把已验证行为推翻、还要新造"Core 实际端口发现机制"（文件/环境变量/握手），引入未验证复杂度。② 动态端口价值是支持多实例并存，但本架构自始就是单机单用户、单一共享 browser（§5 已定），无验证过的"同时跑两个 Core"场景——为不存在的需求预铺设施，与已否掉的"跨平台常驻""GUI 进度条+取消"同类坑。③ 固定端口最贴合"薄包装"精神：GUI spawn Core 后直接往写死的 8787 发请求，无需进程间端口协商。
- **单实例复用行为（明确，避免重复起 serve 时即兴排查）**：GUI 启动先连 `127.0.0.1:8787`；**连得上 → 复用已存在的 Core**（顺带实现"GUI 关了 CLI 还能连"诉求），**连不上 → 才 spawn `serve --port 8787`**。`serve` 监听遇到 `EADDRINUSE` 时**直接报错退出并给出清晰提示**（"端口 8787 已被占用，可能已有 Core 实例在运行"），**不做**静默复用/自动接管已有实例——检测/接管是更复杂逻辑，无验证过的必要性，出错让人知道发生了什么，比悄悄"智能处理"更符合本线简单直接风格。

---

## 9. P6 契约小 PR 决策（SessionWatcher 三缺口，P5 前先补，2026-08-06 拍板）

- **背景**：P5 渲染层直接依赖 P6 服务契约。`SessionWatcher`(`src/session/SessionWatcher.ts`) 现状已被盘点——`checkOnce(): Promise<'online'|'offline'|'unknown'>` 在共享 context 上 newPage 探 `homeUrl`；`start(onChange)` 仅状态变化回调；`RuntimeCore.watchSession` 每调用建独立 context；`/api/stream/status` SSE 新连接遍历 provider 各起 watchSession、仅 browser 已起时有效。**三个真实缺口**：
  1. **SSE 无初始快照**：新连接只推变化，消费端首屏只能显示"未知/空白"直到首个事件；
  2. **`online` 语义两维度混淆**：`/api/providers.online` = `isLoggedIn`（= `data/sessions/{p}.json` 文件存在），而 status SSE 的 `online` = 实时探测 session 仍有效；"有存档 ≠ 还活着"，两处各自表达不同维度、GUI 会打架；上一轮曾定"二元合并（文件存在 且 实时通过 = online）"，但合并会把"从未登录"与"登录过但 session 失效"两种性质不同的不在线坍缩成同一结果，丢信息（详见下决策项 2 改判）。
  3. **每连接每 provider 各起一个 context**：1 GUI 连上来 = 5 个 context 常驻探测，未去重。
- **决策**：**先发 P6 契约小 PR 补这三缺口，再搭 GUI 骨架**（不揉在一起，守 commit 边界=验证边界）。范围卡紧，不扩大、不碰 BrowserManager 生命周期（守 §8.1）：
  1. **补初始快照**：SSE 连接建立时先推一条当前全量状态（各 provider 当前 `online`/探测态），消费端无需各自写"启动先查 REST 兜底"补丁；
  2. **显式定义三态枚举并写进本 decisions-log**（避免 GUI 歧义 + 以后改要连带 GUI 返工）。**改用三态，不从二元合并坍缩**——理由见下「决策项 2 改判」：REST `/api/providers` 与 SSE `/api/stream/status` 用同一套三态枚举，消除两处语义不一致（核心诉求仍在，只是实现从"合并成布尔"改为"统一成三态、分别表达不同维度"）：
     - **`never_logged_in`**：`data/sessions/{p}.json` 不存在 —— GUI 显式「登录」按钮，用户该动作=首次登录；
     - **`online`**：文件存在 **且** 最近一次实时探测未跳转登录页（session 仍有效）；
     - **`expired`**：文件存在 **但** 实时探测跳转登录页 / 超时 / 其他未通过 —— GUI 显式「重新登录」按钮 + 可提示"凭据可能过期需排查 storageState"。
     - **不增加探测成本**：文件是否存在、实时探测结果本来分别在手，三态只是最后聚合维度不同，非新增复杂度；且区分 `never_logged_in` vs `expired` 正是 `p5-gui-architecture.md` §7「登录管理」区「登录/重登」两个不同按钮文案/动作的本职，非节外生枝。
     - **实现边界（不扩大改动面）**：内部 `SessionWatcher.checkOnce` 仍返回 `'online'|'offline'|'unknown'`（实时探测维度），三态是 HTTP 层（REST `/api/providers` + SSE `/api/stream/status`）基于"文件是否存在 + 实时探测结果"的**聚合**，不改 `SessionWatcher` 自身返回值形状；`openStatusStream` 里按 provider 维护"是否已存在凭据文件"的判定即可。
     - **`unknown` 内部态映射规则（动手前由 Claude 提醒、显式定形，避免随手处理留下返工）**：`SessionWatcher.checkOnce` 返回 `'online'|'offline'|'unknown'`,`unknown` = 探测本身失败 / 还没跑完（如刚起 context、首 tick 未完成）。**映射：文件不存在 → `never_logged_in`（无论探测结果）；文件存在 + 探测 `offline`（明确跳登录页）→ `expired`；文件存在 + 探测 `online` → `online`；文件存在 + 探测 `unknown` 或尚未探测（`undefined`）→ 乐观落 `online`**。理由："探测还没做完 / 探测异常"不该被解读成"已确认失效"（那会误导用户去重登一个其实可能没问题的 provider），除非有**明确的失败信号**（`offline` = 已跳登录页）才判 `expired`。REST 在无 SSE 连接、无实时探测时同样按此规则乐观给 `online`（由 SSE 后续细化）。
  3. **显式定义 context 生命周期**：SessionWatcher **复用同一个 context 反复探测**（不每连接新开），降低开销、状态对齐可控；与 §8.1"不碰 BrowserManager 生命周期"对齐（复用而非重建最安全）。去重：按 provider 单实例 watcher，多 SSE 连接共享同一 watcher 的推送集（现有 `statusClients` 已是 Set，天然支持）。
- **纪律**：这三个缺口本质是"服务契约不完整"而非"GUI 实现细节"，在契约层解决，不靠消费端 TODO 掩盖（否则以后 debug GUI 显示问题时分不清 GUI 画错还是底层数据没对齐）。
- **顺序**：本小 PR 之后才进 Electron + Preact 骨架搭建。
- **决策项 2 改判（2026-08-06 收口后、动手前再拍板）**：原 §9 决策项 2 写的是"二元合并——`online` = 文件存在 且 实时通过，其余一律 offline"。经 Claude 复核建议改为**三态**（`never_logged_in`/`online`/`expired`），**不合并**。理由：二元合并把"从未登录"与"登录过但 session 失效"压成同一 `offline`,丢信息——前者 GUI 该显示「登录」、后者该显示「重新登录」且可能需提示凭据过期,两种动作/信号不同;而区分不增探测成本(两块信息本就在手)。此改动**未进代码、仅文档层面**,故直接更新本 §9 定义即可,不走补偿流程;状态枚举定形后再写小 PR 代码,避免返工。

---

## 10. 已知环境限制：WorkBuddy 沙箱 safe-delete 拦截器误删 + git rename 写入被拦（2026-08-06 踩到）

- **现象**：本仓在沙箱环境下执行 `npm install`（重组依赖树 / reify cleanup）时，safe-delete 拦截器将 **23 个已 tracked 源码文件**误判为"危险删除"并静默移除（`src/network/*`、`src/providers/*`、`src/server/RuntimeHttpServer.ts`、`src/session/*`、`src/gui/*` 等），`git status` 整片 `D`。另：`git checkout/restore` 的原子 rename 写入也被该拦截器静默拦截，导致 `git restore --worktree -- src/` 报成功但文件实际落不了盘。
- **根因**：沙箱对 `rm` / `unlinkSync` / `rename`（git 写入走 rename）的全局 hook 干扰了 npm 正常文件操作；这是**环境层**限制，非代码缺陷。
- **正确恢复路径（已验证，零 diff 收口）**：
  1. HEAD 未 push、无 commit 时才可纯 git 恢复；先 `git ls-files src/` 比对磁盘缺失文件定位被删清单；
  2. **不要用 `git checkout/restore --worktree`**（rename 写入被拦，文件落不了盘）；改用 `git show HEAD:<path>` 取 blob，再用 node `fs.writeFileSync` 直接写回（open/write，非 rename）；
  3. **消除 CRLF 噪声**：`git show` 的 smudge 过滤器会写出 CRLF，而索引存 LF → 恢复后 `git status` 显示纯换行符 `M`。终局用 `git cat-file blob HEAD:<path>`（raw 无 smudge）重写全部 tracked 文件，字节级对齐 HEAD（`git diff HEAD --stat` 仅剩预期的删除/新增）。
- **教训**：
  - 在沙箱内执行 `npm install` / `git rm` / `git checkout --worktree` 等写操作时，**先意识到此环境坑**：npm install 可能误删、git 恢复可能落不了盘。
  - 大批量文件"消失"先查 `git ls-files` 比对磁盘，确认是环境误删而非真改动；HEAD 未被污染时优先 git 恢复，避免手动重建引入偏差。
  - 与 §2 claude headless、gemini 429 同类——属"环境/外部风控不确定性"，记一笔防再踩。

---

## 11. 测试开关 AIRUNTIME_HARD_CAP_MS（2026-08-26，仅测试用，常驻留痕）

- **用途**：验证「硬上限截断兜底」路径时，把默认 180s 硬上限**临时调低**（如 `15000~20000`ms），让长文 provider 在可控时间内触发 `truncated:true`，从而断言透传链路（HTTP 响应 `truncated` 字段 + `[run]` 日志 + 日志记入）完整打通。
- **三处一致设计（关键）**：`ResponseListener.RESPONSE_HARD_CAP_MS`、`BaseWebChatAdapter.WAIT_RESPONSE_HARD_CAP_MS`、以及 `captureAnswer` 中 primary 分支的网络捕获超时（`netTimeoutMs`，原来硬编码 `120_000`，2026-08-26 评审修为引用 `WAIT_RESPONSE_HARD_CAP_MS`）——**三处都经同一解析点 `resolveHardCapMs()`（src/config/hardCap.ts）**，优先级 `env AIRUNTIME_HARD_CAP_MS` > `data/settings.json hardCapMs` > 默认 180000。理由：网络层兜底（`resolveAccumulated(false)`）、`waitForResponse` 整体信封（remaining 预算）、primary 网络捕获等待是三道独立闸门；任一处仍卡死 120s 都会让截断路径验证不可控。三处一致收紧/放宽，测试才能稳定复现、且不会出现「硬编码 120s 抢在 env 之前触发、把本该继续等的请求提前误判为截断」的隐患。
- **默认值零影响生产**：env 未设或非法值、且 `settings.json` 无 `hardCapMs` → 回落 `180000`ms。生产环境**绝不设**此 env，也**绝不**在 `data/settings.json` 留 `hardCapMs`。
- **流程红线（2026-08-26 评审）**：验证完**必须恢复默认**（删 env 后重建 exe），否则生产会跑在缩短的硬上限下、长文 provider 被过早截断。本开关**写进 decisions-log**（即本条）留痕，确保日后排查知道「曾为测试改过」。
- **验证步骤要求（评审）**：① 阈值先实测首 token 时间再定（不要拍脑袋）；② markdown 截断客观标准 `<30%`（截断组应明显短于完整长度）；③ **必须有对照组**——低阈值组断言 `truncated:true` + 日志 warn + `/run` 记入 + markdown<30% 正常长度；默认 180s 组断言 `truncated:false`。
- **⚠️ 对照组 gemini 特殊处理（2026-08-26 评审修）**：gemini 走 shadow 模式，`captureAnswer` 在 shadow 分支把 `truncated` **写死为 `false`**（因对外 text 恒取自 DOM、其完整性不受网络捕获 15s 软超时影响）。故对照组若覆盖 gemini，**应断言其 `truncated` 始终 `false`**，绝不能预期 `true`——否则会误判为回归。该字段仅对 primary（chatgpt/claude/deepseek/qwen/qianwen/yuanbao）有意义。

- **env 透传在「双击 exe」场景下实测失效（2026-08-27 翠花实测根因）**：`AIRUNTIME_HARD_CAP_MS=18000` 在 `.bat set` + User 级注册表都设了，但 Core 实测 62/69/90.3s 仍走 120s 默认——`resolveHardCapMs()` 读到的 env 始终为空、`ok:false` 直接失败而非截断。根因 = Windows **UAC 提权**会创建新令牌、不继承父进程 User 级 env；Electron 打包 exe 经 `main.ts` `spawn(SERVE_BIN, [...], { env: process.env })` 启动时，`process.env` 里已无该 User 级 env。结论：在「双击 exe + 提权」这条路线上**依赖 env 不可靠**。
- **可靠来源：`data/settings.json` 的 `hardCapMs`（2026-08-27 新增，绕开 env 继承链）**：`SettingsStore`（`src/config/settings.ts`）读写与 exe 同文件系统的 `data/settings.json`（打包后落点 `app/data/`），`resolveHardCapMs()` 在 env 缺失/非法时回落读它。测试时只需把 `{"hardCapMs": 18000}` 写进打包产物目录的 `data/settings.json`，**双击 exe 不设任何 env** 即可让低阈值生效——彻底绕开 UAC env 不继承问题。env 仅保留作开发机 CLI 快速覆盖。
- **双点诊断日志（2026-08-27 新增，定位 env 丢失段）**：① GUI 侧 `main.ts` 在 `spawn` 前把 `process.env.AIRUNTIME_HARD_CAP_MS` 写进 `core-stdio.log`（`[diagnose] gui.env...`）；② Core 侧 `cli/index.ts` serve 入口 `console.log` `[diagnose] core.env... | resolved hardCapMs=...`。重启一次即可对比两点：若 gui.env 有值而 core.env 无值 → env 在 GUI→Core spawn 链丢失（UAC）；若两者都无值 → User 级 env 根本没进 GUI 进程。本次实测两点均为 `(unset)` + `resolved hardCapMs=18000`（已走 settings.json 通道）。
- **⚠️ 生产清理红线（2026-08-27 强化）**：测试完毕**两件都必须做**，否则生产会跑在缩短的硬上限下、长文 provider 被过早截断：① 清除 User 注册表 `AIRUNTIME_HARD_CAP_MS`（`[Environment]::SetEnvironmentVariable('AIRUNTIME_HARD_CAP_MS', $null, 'User')`）；② 恢复默认重建——把 `data/settings.json` 的 `hardCapMs` 删掉或重置回 `180000`，再 `npm run preelectron && npm run pack`。本开关留痕于此条。

- **情况 A 判定（DOM-网络时间差机制良性，2026-08-28 复测 + 边界）**：因果机制 = **CDP 网络捕获天然比 DOM 流式渲染慢**——网络响应到达时 DOM 往往已先渲染出完整文本；`waitForResponse` 在 18s 硬上限内若网络未追上（deepseek 14.8s / claude 35.7s 实测案例），走 DOM fallback 拿到**完整、自然收尾**内容（复测 netText 与 DOM 文本长度一致、相似度 100%）。**该机制经复测验证为良性（情况 A 成立），不造成内容缺失，无需单独立项。**
  - **⚠️ 记录边界（务必如实写）**：原始那次真正暴露问题的运行（claude 35.7s 才到、被 18s 截断、因走 DOM fallback 故 `truncated:false`）的 **markdown 原文从未留存、无法再逐次验证**；本次复测用的是**不同 prompt（10 字 vs 21 字）、不同一次运行（14.8s 到）**。复测证明的是"当网络在 18s 内追上时内容完整、机制良性"，**绝不能写成"已证实上一轮那次运行内容完整"**——只能做类比推断（因果机制与 prompt 内容无关，两次仅网络到达时间点不同：14.8s vs 35.7s）。后人翻此条时，应看到的是"机制经复测验证良性，原始运行内容未留存、无法逐次验证，但同一因果机制下复测显示不构成内容缺失"，而非"验证过上一轮具体内容"。

- **hardCapMs 泄漏风险 ↔ DOM-网络时间差竞速（2026-08-28 关联补强）**：本次发现**补强**了"必须在 `pack-restore` 强制剥离 `hardCapMs`"的必要性，使两条原本看似孤立的记录连成一体：
  - 原担心：低阈值人为制造截断（生产长文被过早 `truncated:true`）。
  - 新一层危害：若 `hardCapMs` **意外留在生产**，claude 这类"网络常在 15–35s 区间才追上"的 provider 会在生产里**随机、不可预测地触发 DOM-vs-网络时间差竞速**；且因 `network-fallback` 分支**恒 `truncated:false`**，调用方**完全看不到竞速发生过**——多数情况 DOM 兜底拿完整内容（如本次复测），但一旦网络卡更久或 DOM 渲染也遇延迟，风险敞口即在。
  - 结论：**剥离逻辑与 DOM-网络时间差是相关而非孤立的两件事**，共同说明"结构性堵住 hardCapMs 泄漏"的必要性——这也正是 `pack-restore-data.js` 强制剥离 `hardCapMs` 的设计动机（见本条第 4–5 段及 `scripts/pack-restore-data.js`）。
  - **131 字 vs 2027 字（18s vs 120s，qwen 实测，截至 2026-08-28 最直接的 hardCapMs 泄漏量化反例）**：18s 低阈值下 qwen 仅捕获 `netText` 约 **131 字**（部分、未完成）即被 `hardTimer` 截断；120s 默认阈值下同一响应完整捕获 **2027 字**、`complete=true`。这组对比量化证明：若 `hardCapMs` 意外留在生产（缩短硬上限），长文 provider——尤其 qwen 这类 ~67s 才完成的——会被过早截断、丢失 **93%+** 内容。这是"低阈值配置经 settings.json 通道潜入生产"危害最直白的实测量化；任何人想放宽"pack-restore 强制剥离 hardCapMs"这条红线时，这组数字是首选反例（与本条末"hardCapMs 泄漏 ↔ DOM-网络时间差竞速"互为表里）。

> 关联：`truncated` 字段语义分叉 + shadow 恒 false 说明见 `docs/agent-integration-guide.md` §7；`[run]` 调用级日志补丁见 `src/server/RuntimeHttpServer.ts` 的 `/run` handler。

---

## 12. 日志时间戳是 UTC（带 Z）——读日志务必 +8h（2026-08-26 校准）

- **事实**：`gui-events.log`（jsonl GUI 操作日志）与 `core-stdio.log`（Core 控制台）的时间字段均为 **UTC**（ISO 8601 带 `Z` 后缀）。
- **纪律**：分析日志时**先 +8 小时**换算成北京时间，再与用户截图 / 本地时间对线。否则会出现「时间对不上」的假矛盾。
- **踩坑实录**：gui-events.log 显示 `07:14Z`，曾被误当本地时间、与用户截图 `15:14` 对不上 → 误判「日志缺失 / 程序错乱」。实则 `07:14Z + 8h = 15:14` 完全吻合。根因只是没换算时区。
- **排查 GUI / 真机时间线时，第一反应应是「先换算时区」**，而不是怀疑日志缺漏或程序异常。
- **留痕位置（双写，评审要求）**：本条记在 decisions-log 方法论纪律 + WorkBuddy 用户级 `MEMORY.md`。

## 13. 待办追踪（开放问题，不阻塞 Group A 提交）

- **session-expired 假阳性排查 —— 两个独立的 30s 超时场景，勿混为一谈（Task #110，2026-08-28 立项）**：Group A 验证中 claude/chatgpt/gemini 三家报 `session expired`。原 §13 把两处不同根因的 30s 超时混写、且归因与修复位置自相矛盾（同段既写"归因 `openNewChat`"又写"修复用于 `sendPrompt`"），已据代码 `git blame` + commit 注释核实纠正，明确拆分如下：
  - **场景 A（2026-08-06，§7）：headless 下 `openNewChat` 30s 超时 —— 已收口，与本次无关**。claude 在 headless 模式不渲染可编辑输入框（反爬），`openNewChat` 阶段 `waitForSelector('div[contenteditable="true"]')` 永不成立 → 30s 超时（见 §7：根因 headless、修复 = 强制 headed `core.start({ headless: false })`）。此场景已由 §7 解决，**不是** #110 的对象。
  - **场景 B（2026-08-28 Group A）：`sendPrompt` 水合慢 30s 超时 —— 本次修复对象**。claude 长文水合慢、输入框晚于 30s（Playwright 默认）出现在 DOM，`sendPrompt` 内裸 `waitForSelector(sel)` 超时 → 被当"发送失败"/误判。修复 commit `e431c8a` 引入 `SEND_INPUT_WAIT_MS = 60_000` 并**仅用于 `sendPrompt`**（`BaseWebChatAdapter.ts:133`，取代裸 `waitForSelector`）；常量注释白纸黑字写"sendPrompt 写文本前等待…claude 长文水合慢、输入框晚于 30s 出现→超时抛错误判"。**修复位置是 `sendPrompt`，不是 `openNewChat`**（原 §13"归因 openNewChat"为文档错误）。

- **session-expired 真过期 vs 误判 仍不可区分（保留，未变）**：mtime 检查只能证"会话旧"，**无法区分"真过期"与"网络抖动/页面加载慢被超时误判为过期"**——两者日志表现可能一致，故"自然过期"结论仍存假阳性可能。该不确定性是 #110 立项初衷，与修复落在哪个函数无关。

- **⚠️ `openNewChat` 裸 `timeout: 30000` 残留风险（与 #110 同构、从未被任何修复覆盖、未经真机验证）**：`BaseWebChatAdapter.ts:111` 的 `openNewChat` `waitForSelector(sel, { timeout: 30000 })` 自初始 commit `afa3565`（08-03）起**从未被 Group A 或任何 commit 改动**。场景 A 的 30s 是 headless 根因、已由 §7 强制 headed 收口；但**「headed 下输入框因慢水合晚于 30s 出现」的同构风险在 `openNewChat` 上仍敞开**——与场景 B 的失败模式完全对称，只是调用点不同。
  - **真机复测结果（2026-08-29，`src/debug/verify-110-session-expired.ts` 自动跑，报告 `data/debug/110-session-expired-report.json`）**：claude `openNewChat` 6953ms、chatgpt 11685ms，**远小于 30s，残留风险在有效 session 上未触发**；gemini `openNewChat` 撞到 30s 超时（30785ms，`div[contenteditable="true"]` 未可见），但 `checkSessionValid=false`（gemini 为 shadow provider、已知网络风控、pack mtime 最早 08-27 15:10），该 30s 更可能归因"真过期/未登录"（场景同 §13 原始担忧的"真过期"侧），**非** #110 同构水合误判。↳ 处理路径见下方验收标准执行记录。

- **验收标准（修复后 headed 真机重验，须两个调用点都覆盖，缺一不可 —— 对应 Claude 裁定③）**：
  1. **`sendPrompt` 路径（确认已修复）**：用同样的旧 session（claude/chatgpt/gemini，pack 产物 mtime 分别 08-27 17:45 / 15:01 / 15:10）重跑，确认 `e431c8a` 的 60s 确实解决了当初水合慢误判；若给足时间反而能登入 → 前几次"过期"混有假阳性，须重新审视"自然过期"结论。
  2. **`openNewChat` 路径（验证残留风险）**：专门制造/寻找一次慢水合场景（优先 claude 账号，因 claude 长文水合慢是已知特性），观察 30s 裸超时是否会被撞到。
  3. **结果分流**：若 `openNewChat` 在真机被撞到 → 回头将其 30000 提至 60s（裁定②，此时为"确认问题后修复"、证据更硬）；若未撞到 → 本 § 记为「已知理论风险、同构于 #110 但未实锤、暂不处理」，不再纠结，可真正收尾。

- **执行记录（2026-08-29，headed 真机 harness 自动跑，非人工填表；报告 `data/debug/110-session-expired-report.json`）**：
  | provider | sessionValid | openNewChat | sendPrompt | verdict |
  |---|---|---|---|---|
  | claude | true | ok 6953ms | ok 333ms | both_ok |
  | chatgpt | true | ok 11685ms | ok 743ms | both_ok |
  | gemini | **false** | 超时 30785ms（@:111 的 30000） | — | openNewChat_timeout_30s（归因真过期侧，非水合残留） |
  - **`sendPrompt` 60s 修复**：代码确认 `:133`（`SEND_INPUT_WAIT_MS=60000`）+ 实证 claude/chatgpt `sendPrompt` 均 <1s 返回（输入框已存在、未触达 60s 上限）→ 修复就位 ✓，标准①达成。
  - **`openNewChat` 残留**：有效 session（claude/chatgpt）均未触发 30s；gemini 触发但 `sessionValid=false` → 真过期侧，不构成"有效 session 水合残留"证据。
  - **最终分流（对应标准③）**：有效 session 上的 `openNewChat` 30s 水合残留**未实锤** → 本风险记为「已知理论风险、同构于 #110 但未实锤、暂不处理（**裁定②不执行**）」，可真正收尾。
  - **诚实边界（与 §14.2 同源，三项限制须一并记入，避免后人过度信任）**：
    - **gemini `sessionValid=false` 实为三种读法并列**（非两种）：(a) 真过期/未登录（与 shadow provider 网络风控、最旧 session 一致，更可能）；(b) 慢水合 + `checkSessionValid` 在 5s 时误读为未登录，则 30s 即 #110 同构水合残留实锤；(c) **沙箱出口 IP 本身触发了 gemini 风控**（与"真过期"日志表现无法区分）。当前数据无法 100% 排除 (b)/(c)；若要彻底排除 gemini 歧义，需带显示器真机 + re-login gemini 复测（非 #110 代码缺陷，属独立维护项）。
    - **运行环境是沙箱而非"带显示器的真机"**：2026-08-29 复测由 WorkBuddy 在沙箱内以 `headless:false` + offscreen 跑出（确为真 headed 渲染、非纯 headless），但**沙箱网络环境与用户日常真机不同**——对 gemini 这类已记录风控敏感的 provider（曾撞 429 / ERR_CONNECTION_CLOSED、至今留 shadow 档位）尤其不可直接外推。
    - **样本量 N=1**：每个 provider 仅跑一次。"水合慢"本身是**间歇性**现象（非每次都慢），单次样本只能证明"这一次没撞到"，不能证明"这个风险不会被撞到"——故本 § 结论保持「未实锤、暂不处理」而非"风险已排除"，措辞上的 hedge 即为此。

- **状态**：`sendPrompt` 修复已合并（场景 B 已修复）；`openNewChat` 加固（裁定②）**经 2026-08-29 headed harness 真机复测、有效 session 未实锤、不执行**；`#110` 重验已完成（headed harness 自动跑 + JSON 落盘，agent 读 JSON 判定，无需人工贴报告）。gemini `sessionValid=false` 为独立事项（shadow provider 网络风控/会话过期），按需 re-login，不属 #110 代码缺陷。

---

## 14. 元宝深度思考（Risk③）验证范围收窄（2026-08-29 收口）

- **背景**：`yuanbaoContentExtractor`（`src/network/protocols.ts:309`）用 `type==='text'` 守卫排除思考/检索帧，但该守卫对"深度思考模式下的实际帧结构是否仍为 `type:'reasoning'`（被正确排除）还是也用 `type:'text'` 仅 msg 内容不同（守卫失效、思考内容污染正文）"——**未经验证**。
- **真机数据**：2026-08-29 真机双轨（`data/step3-dual-track-new.json`）yuanbao 深度思考轮 sim=93.4%，根因归因 = net 文本末尾多出 `[](@replace=0)` 引用占位符 artifact + CRLF/LF 行尾差异；**去占位符+归一换行后 net/sel 逐字符相等、4gram=100%** → 默认路径（快速回答）下内容完整、无丢失。
- **⚠️ 关键前提（截图铁证，2026-08-29）**：元宝的「深度思考」是输入框上方手动下拉选项（模型→快速回答 / 深度思考 / 专家模式），**默认选中"快速回答"**。Runtime 的 `/run` 调用路径（adapter 里无任何切换模型的动作）在默认情况下**不会进入深度思考模式**，除非用户上次手动切过且状态被浏览器持久化记住。
- **决策——有意识收窄验收范围（非"验证通过"）**：
  - **默认路径（快速回答）**：✅ 已用真机数据验证内容完整、artifact 归因清楚（末尾占位符+行尾差异）→ **#118 达标**。
  - **深度思考场景**：❌ **未验证**，明确排除出本次验收范围。理由：(a) 该模式需用户手动下拉切换，Runtime 当前不具备自动触发能力；(b) 默认调用路径不会进入此模式。
- **已知局限（留痕，与 §2 claude CP1252 / §4 chatgpt 白名单同类处理）**：
  - `yuanbaoContentExtractor` 的 `type==='text'` 守卫对深度思考帧是否有效，仍是**未验证假设**。
  - **状态更新（2026-09-10 审计订正 —— 本条须按模式拆分理解，不可整体读作"已验证"或"全未验证"）**：
    - **专家模式（= 深度搜索）已验证通过**：issue #1（commit `998fda5`）实证其走 `{"type":"deepSearchAgent","contents":[{"type":"text",...}]}` 帧；`yuanbaoContentExtractor` 已扩展为同时接受 `text.msg` 与 `deepSearchAgent.contents[].text`，真机验收 `netText` 可靠非空（短答 231 字 / 长答 3011 字，`complete=true`）。详见 §25.1。
    - **深度思考仍属未验证**：`src/network/protocols.ts:367` 注释指出，深度思考 / 检索模式若改用 `{"type":"reasoning"|"search","msg":...}` 帧下发，则当前守卫（仅接受 `text.msg` 与 `deepSearchAgent.contents[].text`）**不适用**，须真机深度思考复测（硬门槛）验证，不能靠加过滤解决。
    - **结论**：本条「未验证假设」对**深度思考**依然成立；仅**专家模式**那一部分已被 §25.1 关闭。二者帧结构不同，勿相互套用结论。
  - 若未来 (a) Runtime 增加了预设对话模式的能力（如自动选"深度思考"），或 (b) 元宝把默认策略从"快速回答"改成"深度思考"，**必须重新跑此项验证**，不能默认"当初测过"。
  - 排查时若发现 yuanbao 输出含异常推理/思考类文本片段，应首先想到"可能进入了深度思考模式、type 守卫未拦截"，而不是从头排查协议端点。
- **与 §3.1 "4012=截断"教训的对偶**：那次是"没验证却当成结论"；本次要避免的是"决定不验证被后人误读成验证过了"。本条留痕确保后人一看就知道"这个坑当初是有意跳过的、不是漏测的"。

### 14.1 qianwen primary 决策——多样本验证后确认翻 primary（2026-08-29 二次反转）

- **事件经过（一日三变）**：
  1. **上午**：凭单条短样本（Q01, ~200 字, net==sel 100%）翻 primary → `cc8cca6`。
  2. **下午**：Claude 按 §9 的 4-sample 标准质疑 → 补齐多样本（6 条 qianwen）→ 发现 #5 Δ=-284 → **误判为"丢图片 URL"、撤回 primary** → `923d4fe`。
  3. **傍晚（本次）**：用户截图铁证——千问生成的是 **Word 文档附件**（非图片），且明确决策：**文档/图片附件属已知绕过坑、user 使用时避免触发、只保证纯文字内容完整即可**。排除文档 artifact 后重算：6 条纯文字相似度 **88.7% / 89.3% / 95.9% / 96.4% / 93.0% / 95.4%**，LCS diff 确认**零文字丢失**。

- **真机数据（data/step3-dual-track.json，6 条 qianwen，全部差异已定位）**：
  | # | 原始 sim | 排除文档后 | 差异内容 | 性质 |
  |---|---|---|---|---|
  | 0 | 88.1% | 88.7% | net `---` vs sel `* * *\n` | markdown 水平线等价写法 |
  | 1 | 88.7% | 89.3% | 同上 | 同上 |
  | 2 | 95.7% | 95.9% | 同上 + CRLF/LF | 渲染+换行格式 |
  | 3 | 96.2% | 96.4% | 同上 | 同上 |
  | 4 | 92.6% | 93.0%（Δ=0） | 卡片占位符 vs 标题 | 弱功能性 |
  | 5 | 78.9% | **95.4%** | Word 文档卡片 `[(doc_common_card_1)]` vs 元数据 | **绕过范畴** |

- **最终判定**：qianwen 网络捕获的**纯文字内容完整**（无任何正文丢失）。所有差异均为结构性 artifact（markdown 渲染、文档卡片元数据、换行格式）。→ **翻 primary 安全**。
- **⚠️ 文档/图片附件（Word 卡片）触发规律（实测修正，替换旧"低概率/可避免"措辞）**：
  - 千问在 prompt 要求**较长输出**（「约 800/1500 字」等真实常见请求）时会**稳定**生成 Word 文档卡片，并非偶发。`QUESTION_BANK` 13 道题全是「约 200 字」模板，系统性避开触发区间，导致此前低估发生率；测试集唯一撞上卡片的样本（#5, sel 1614 字）是"输出够长"这一条件在决定是否生成，而非运气。
  - **两层防御（缺一不可）**：
    1. **一线防护（agent 集成指南 / 调用引导文档层）**：注明"要求纯文字回复、避免触发文档卡片"——低成本第一道防护，**已在 `docs/agent-integration-guide.md` §9 落地**（2026-08-29）。文档仅是**建议性**，无法保证 100% 生效，故必须有第二层。
    2. **二线兜底（代码层，已实现）**：`stripArtifactReferenceTokens`（`src/network/protocols.ts`）已对两类占位符统一 strip，并作为 `QIANWEN_PROTOCOL` / `YUANBAO_PROTOCOL` 的 `postProcess` 挂接（2026-08-29 实现）。**此条与 yuanbao `[](@replace=0)` 引用占位符属同一性质、同一批次，两者已于同一批次一并处理，未厚此薄彼。**
- **卡片占位符** `[(doc_common_card_1)]` 在翻 primary 后会透出（仅当回复含文档卡片时出现），与 yuanbao `[](@replace=0)` 同级——两者统一 strip 已于 2026-08-29 实现（同一批次，见上）。
- **教训链（本条独有三层反转）**：
  - 第一层→第二层：§9 多样本标准拦下了"单次 100% 就翻"（**对**，该拦）。
  - 第二层→第三层："丢图片"归因错误——没看原始 diff 就把 Δ=-284 定性为"内容缺失"（**错**，应先 LCS 定位再下结论）。
  - **原则沉淀**：多样本发现低相似度时，下一步必须是 **LCS diff 定位具体差异字符**再定性，不能凭 Δ 字节数猜原因。
- **⚠️ 状态成熟度提示（查阅 §1 表格时务必结合本条）**：qianwen 翻 primary 是 2026-08-29 日内经历**一次反转**（先翻 `cc8cca6` → 因误判"丢图片"撤回 `923d4fe` → 用户截图证伪后重翻 `9e3a1bc`）后确认的，判断较新、**非"从一开始就稳定"**。history 中保留这三次提交（未 squash）即该反转链路，供后人核查；本 §14.1 完整记录一日三变，勿将 §1 表格的 `primary` 误读为未经波折的结论。

### 14.2 yuanbao primary 决策——7 样本双轨验证后确认翻 primary（2026-08-29）

- **硬前置**：`1345f61` 已把 `stripArtifactReferenceTokens` 挂到 `YUANBAO_PROTOCOL.postProcess`（§14.1 二线兜底同一批次），`[](@replace=N)` 引用占位符在真实网络流中可被剔除——这是翻 primary 的必要前提，此前（§1 表格）维持 shadow 正是因此。
- **评估方法（对标千问 §9，刻意覆盖长输出）**：真机双轨 7 条 yuanbao 样本（2 短 + 2 中 + 2 长 + 1 超长 1500 字）。覆盖长输出的直接动因：千问那次教训是 `QUESTION_BANK` 全是短输出、系统性避开文档卡片触发区间导致低估发生率；故本次强制含 600/800/1500 字长输出压测。
- **三项判定（基于 `data/step3-dual-track.json` 真实数据，报告 `yuanbao-primary-eval-report.md`）**：
  1. **`@replace` strip 生效**：7/7 样本 `netTextFull` 中 `@replace` 出现次数 = 0（对应 `1345f61` 已 merge 代码，可直接核对）。
  2. **纯文字完整性**：剥离 markdown 格式标记后 net/sel **逐字符相等**（Y5/Y6/Y7 原始 sim 0.90/0.95/0.96 低分根因是 net 多保留 `**粗体`/`# 标题` 格式标记，非文字丢失；与千问行尾差异同类，属"非内容性差异"）。
  3. **长输出无新 artifact**：真机发现 UI 层「相关视频」卡片（用户截图铁证），但 `"相关视频"` 在 netTextFull / selTextFull 各 = 0 次 → 视频卡片在聊天消息区域外 UI 渲染、不进文本流，翻 primary 后不会透出（与千问 `[(doc_common_card_1)]` 不同，后者嵌入回复文本流内）。
- **结论**：元宝翻 primary 安全，已于 `review/yuanbao-primary` 分支（`4c9afe3`，待 merge 到 master）落地 `src/providers/yuanbao.ts: captureMode 'shadow'→'primary'`。
- **⚠️ Claude 独立审核边界（本次明确）**：Claude 审的是**论证结构**而非原始数据——因 `data/*.json` 按决策记录为 gitignored，他无法独立复核 netTextFull/selTextFull 原始内容，判断建立在报告推理自洽 + 方法比千问那次更严谨上。这与前几轮能直接拉 GitHub commit diff 核对不同，该边界须在交接/无人跟进时特别标注，避免把"报告写得好"误当"数据已验证"。
- **翻 primary 后行为变化**：输出从纯文本变为 markdown 格式文本（含 `**粗体`/`# 标题`），属信息量增加非丢失，与 deepseek/qwen/chatgpt 翻 primary 时一致；下游若不预期 markdown 需做 render 或 strip。

---

## 15. 后续维护定案（2026-08-30 收口，经三方交叉审核）

> 来源：`后续维护定案报告-2026-08-30.md`（Work Buddy 6 条 + Claude 3 条 + 翠花 6 条建议交叉审核后的最终裁定；翠花/Claude 均基于真实代码/commit 实证，非推测）。本 § 只固化**文档侧**结论（PR 自检清单 / 三层审核 / 并发纪律 / 明确否决项）；代码侧（verify-build、call-ledger、GUI 时间戳、正则巡逻）另行分批走 review 分支。

### 15.1 PR 自检清单（合并 ①④⑤⑥，CI 不做）

- **文档防滞后（①收缩采纳）**：新增 / 翻 primary 任意 provider 时，必须同步三处并保持一致 —— ① `README.md`「已支持的 Provider」表；② 阶段进度表（如 P2 的 `N/N 实跑闭环`）；③ 对应 commit SHA（翻 primary 的 `cc8cca6` / `9e3a1bc` / `4c9afe3`）。锚定 SHA 便于后人 `git show` 直接核对，避免文档进度表滞后于代码（本次 README 漏 7 家中的 qianwen/yuanbao 即真实病灶）。
- **`src/debug/` 整理（④大幅缩水）**：只加 `npm run verify:all`（零文件改动，按已知顺序逐个跑 30 个 harness），**不做全量分类归档**（重排是无验证收益的大改动面，违反 commit 边界纪律；归档推迟到"真撞到过期脚本"再处理）。
- **依赖锁版本（⑤收缩为一行）**：现状 `package-lock.json` + `npm ci` 已管住日常锁定；升级 Playwright/Chromium **必须走完整 7 家双轨回归**（caret 浮动只影响新装环境边缘场景，不单独写升级路径文档）。
- **安全红线（⑥并入）**：PR 提交前自检一行 `git ls-files | grep -E "session|secret|token"`，确认无 `data/sessions/*` / `.env` 等敏感文件入库；现状 `data/sessions/`、`.env` 均已 gitignore 达标。
- **CI 不做（①明确）**：仅为 markdown 一致性检查养一条 GitHub Actions 流水线是杀鸡用牛刀；自觉执行掉链子的代价（文档滞后两天）远低于维护 CI 成本。
- **状态（2026-09-09 审计补充）**：`npm run verify:all` 与 C1–C4（verify-build / call-ledger / GUI 时间戳 / 正则巡逻）同为 §15 已记录、未落地的决策，至今未实现（`package.json` 无此键，历史提交亦无）；本 §15.1 ④「只加 verify:all（零文件改动）」属计划表述，非已完成声明。归为待办，与 C1–C4 同列。

### 15.2 三层审核机制（Claude-B 采纳，成本接近零）

把 "work buddy 改分支 → 翠花独立复核（拉真实 commit diff，不采信复述）→ Claude 基于 GitHub diff 核对 → 批准合并" 固化为正式条目，而非只存在于聊天记录与习惯里。审核方各自基于**真实代码 / 真实 commit** 判断，复述 ≠ 事实（与 §6 "work buddy 复述 ≠ 真实代码" 同源）。

### 15.3 并发调用纪律（翠花①，P0 先立纪律再谈代码）

- **实码确认漏洞（P0）**：`RuntimeHttpServer.ts` 的 `/run` handler 零并发守卫（inflight / lock / busy / 队列 / 409 全无）；`control/stop`、`settings/restart` 也不检查 in-flight —— A 调用跑一半、B 一句"重启浏览器"就能把 A 的浏览器连锅端。这不是过度担忧，是真漏洞。
- **最小版（今天就能立，零代码）**：① 同 provider 串行投递（不并发同一 provider 的 `/run`）；② 重启 / 停止类操作只在无 in-flight 调用时才做。
- **代码层防护（往后若需要，明确边界）**：`/run` 返回 `409` + `busy:true` 拒绝并发；**不做排队**（排队 = 隐式重试，是项目最忌讳的隐式机制）。

---

## 16. 明确否决项（防半年后被重新提议，理由留痕）

> 这四项均卡在 "未验证需求不预铺设施" 这条项目一贯门槛上；理由写入本 §，防止未来有人（包括翠花自己）忘了当初为什么否决。

- **定期探测告警（② 明确不做，本轮最重要否决项）**：7 家全量探测 = 每家至少一次真实对话 = 消耗站点配额 = 风控敏感期自曝信号，与已立项的 "上游限流 / 风控" 风险战线正面冲突（与 "测试用机制悄悄跑进生产" 同构错误）。改为：不做常驻探测，按需单探 + 复用现有 SSE `expired` 事件驱动告警，零新增探测流量。
- **排队机制（翠花①代码层扩展的否决）**：隐式重试，项目最忌讳的隐式机制。并发靠 "串行投递 + 409 拒绝" 解决，不为 "未来可能的并发" 预铺排队基础设施。
- **CI（①对应否决）**：仅为 markdown 一致性检查养流水线不划算（见 §15.1）。
- **常驻泄露扫描（⑥对应否决）**：现状 `data/sessions/`、`.env` 已忽略达标；"定期扫描" 又是常驻机制，犯了跟定期探测同样的病。

---

## 17. 已知未收口问题：hasVisibleLoginButton 对 qwen / gemini 误判在线状态（2026-08-31 发现）

> 与 §13「待办追踪」同源：开放问题留痕，不阻塞提交，避免半年后重复排查。

- **⚠️ 最终结论（2026-09-11）：本条「误判」假设已证伪 —— 勿再作为待修 bug 处理**。qwen / gemini 两侧均经真机复验定案为「登录态真过期」，`hasVisibleLoginButton` 判定逻辑无责（详见本条末尾「排查结论」）。下列现象描述保留历史原貌，仅作成因记录。
- **现象**：在线探测 `checkSessionValid` 中，qwen（候选 `textarea.message-input-textarea`）与 gemini（候选 `div[contenteditable="true"]`）每轮均命中输入框（`visible:true`）但 `stillOnLogin:true` → 判 `offline`。二者输入框实际可见，且 qwen 经翠花实测可正常调用，说明 `hasVisibleLoginButton()` 把某非登录元素（疑似账户菜单 / 头像按钮）误判为登录按钮。
- **与 #110「800ms 未水合」假阳性的区别**：性质不同。本次 #110 修复（2026-08-31，见对应 commit）只解决 qianwen/yuanbao 因水合不足导致的误判，不覆盖 `hasVisibleLoginButton` 误判。qwen/gemini 的 `offline` 在修复前后一致存在，属独立问题。
- **待办**：单独排查 `hasVisibleLoginButton` 选择器 / 判定逻辑，或确认 qwen/gemini 真有登录态异常。
- **排查结论（2026-09-10 真机 headed 复验，工具 `src/debug/diagnose-login-kw.ts`，本地 debug harness 不入库）**：
  - **qwen 侧 —— 定案为「真过期」，非代码误判**：
    1. 登录态过期时复跑：页面截图显示右上「登录」（黑底主按钮）+「注册」，无头像无历史会话 → 确为未登录首页；`storageState` 为 41 天前（07-31）。命中元素即真实登录/注册 CTA → `hasVisibleLoginButton` 判定正确。
    2. 重新登录后立即复跑：`checkSessionValid() => true`，**命中「登录判定」的可见元素 0 个**，输入框 `visible=true` → 探测链路在已登录态下工作完全正常。
    3. 故 §17 关于 qwen 的「疑似误判」假设**不成立**；当初判 offline 是登录态真的失效，判定逻辑无责。本条 qwen 侧可关闭。
  - **gemini 侧 —— 亦定案为「真过期」，非代码误判（2026-09-11 补验完成）**：
    1. 2026-09-11 10:13–10:18 重新登录成功（途中经历两步验证 + Google「账号恢复」kpp 挑战，最终通过），`✅ gemini 登录态已保存到 data/sessions/gemini.json`（15,655 字节）。
    2. 登录后首页快照实证（`https://gemini.google.com/app`）：`LoginBtn(visible): false`、输入框 `div[contenteditable="true"] count=2 visible=true`、`stillOnLogin=false`、`result:"online"`，连续 3 次确认 → **已登录态下判定完全正确，无误判**。
    3. 故与 qwen 同因：此前判 offline 系登录态真失效（`storageState` 为 08-26，15 天），`hasVisibleLoginButton` 无责。本条 gemini 侧亦关闭。
    4. 补记：2026-09-10 首次复验时跳 `google.com/sorry/index` + `429` 属**登录期**风控（非探测逻辑问题），与 §7「gemini 因 Google 网络风控不确定性」一致；风控消退后登录即恢复正常。
  - **待办更新（已全部关闭）**：qwen 侧、gemini 侧均定案为真过期，非代码误判。**B1 完整关闭**，不再作为待修 bug。若日后出现「已登录却判 offline」的新样本，再按本条工具路径（`src/debug/diagnose-login-kw.ts --provider <name> --session`）重新取证。
- **证据**：`data/debug/session-watch.log`（2026-08-31 运行，GUI 启动 + 点「启动运行时」后 SessionWatcher 每 60s 一轮探测的原始落盘）。

---

## 18. 元宝「专家模式」被持久化 → /run 超时拿不到结果（2026-08-31 修复）

> 与 §14 / USER_MANUAL §9.2 同源：把"深度思考/专家模式"那条开放风险从"未验证、靠运气不在默认路径"升级为"主动规避"。

- **现象（用户报）**：agent 调元宝时自动进入"专家模式"，耗时长 / 结构不同 → 超时拿不到结果。
- **根因（两层叠加）**：
  1. `src/providers/yuanbao.ts` 的 `CONFIG` **无任何切换/锁定模型的动作**，`openNewChat` 仅 `goto(newChatUrl)` 后 `sendPrompt` 直接打字。运行时的"快速回答 / 深度思考 / 专家模式"完全由 `data/sessions/yuanbao.json` 里**被持久化的偏好**决定——session 文件实测含 `ModelInfoCacheV1` / `task_mode_bg_motion_enabled` 等 localStorage 键，印证"登录态保存时若处于专家模式，之后每次 /run 都继承"。
  2. 专家模式慢且结构不同：SSE 在 reasoning 阶段就很长，常 **>120s 硬上限**（`WAIT_RESPONSE_HARD_CAP_MS=120000`）；`waitForResponse` 信号 C 的 `waitCompleteText(remaining)` 拿不到 `[DONE]` → `netPromise=false`，DOM 门禁 `.hyc-content-md-done` 在专家模式下类名也可能不同 → 两者皆败 → 抛"容器 60s 未出现且网络未匹配"或返回 `truncated` 部分文本。
     - 注：`yuanbaoContentExtractor` 的 `type==='text'` 守卫对专家模式 reasoning 帧**正确排除**（不污染），故主因是**超时**而非结构污染。
- **修复（2026-08-31）**：发送前**强制钉回「快速回答」**（已知默认、已验证路径，<120s）。
  - `src/providers/base.ts`：`ProviderConfig` 新增可选 `modelPin?: { optionText: string }`。
  - `src/providers/BaseWebChatAdapter.ts`：`sendPrompt` 开头调用 best-effort `pinModel(page)`——用**可见文本**定位「模型」下拉（不依赖易变 CSS class），当前已是目标模式则跳过，找不到/点击失败静默跳过（仅 dbg 日志，绝不抛错影响主流程）。
  - `src/providers/yuanbao.ts`：启用 `modelPin: { optionText: '快速回答' }`。
  - tsc 零错误。
- **元宝真实 UI 结构（2026-08-31 headed 截图实证，关键）**：输入框上方是**两类互不相同**的控件，此前曾混淆，现已厘清：
  - **①「模型」下拉（`快速回答 ▼` 触发）**：选项 = `快速回答` / `深度思考` / `专家模式`（同级，决定用哪个模型/模式；`专家模式` 即本 bug 根源）。底层模型（Hy3/Hy4 preview/DeepSeek）在二级下拉。
  - **②「任务模式」pill 栏**：`AI 生图` / `写作` / `解题` / `深度研究` / `PPT 生成` / `数据分析` / `金融理财` / `更多`（并排直点，非下拉项）。
  - ⚠️ **「深度思考」（①内）≠「深度研究」（②内）是两套正交维度**，命名相近极易误判——`pinModel` 据此分域：`MODEL_LABELS`（快速回答/深度思考/专家模式）可作触发器；`TASK_MODE_LABELS`（含深度研究等）列为**禁点名单**，绝不以之展开下拉，避免误点主动开启慢速模式。
- **验证状态（2026-08-31 / 09-01 headed 实跑，全部通过）**：
  - **L1 定位**：`modelPin: 候选节点数=9` 正确 dump 出模型触发器 + 任务 pill；当前为「快速回答」时打 `当前已是「快速回答」…跳过`。✅
  - **L2 反向切换**：临时把 `optionText` 改为 `深度思考` 重跑，打 `当前模型「快速回答」≠「深度思考」→ 尝试切换` + `已尝试从「快速回答」切换到「深度思考」`；回复内容确变为深度思考产物（瑞利散射长文、1334 字）。证明 `trigger.click() → 展开 → getByText(optionText).click()` 整条点击链路真实可用。验完已改回 `optionText: '快速回答'`。✅
  - 回归防护：`pinModel` 取触发器**只从模型域**（`modelNodes = candidates.filter(模型域 && !任务域)`），**永不盲点第一个候选**——DOM 顺序变化也不会误点亮深度研究。
- **残留风险**：`modelPin` 仍靠文本定位，元宝若改 UI 文案（如"快速回答"改名）或 pin 失败，仍可能落入非默认模式（行为同修复前，不更糟，仅 dbg 告警）。§14 / §9.2 的"type 守卫未验证"结论在"专家模式被成功进入"场景下依然成立——本修复是**规避进入**而非验证守卫。
- **类比先例**：chatgpt 用 `newChatUrl: 'https://chatgpt.com/?model=auto'` 钉模型（URL 参数法）；元宝无等价参数，故用 UI 文本定位法。

---

## 19. 全局硬上限默认 120s → 180s（2026-09-01，stopgap，先于 per-provider redesign）

- **决策（Silver 签字）**："先A后B——全局门禁放宽提一下"。A = 把全局默认硬上限 `DEFAULT_HARD_CAP_MS` 由 `120_000` 抬到 `180_000`（`src/config/hardCap.ts`）；B = 按 provider / 模式分别给超时的完整 redesign（`providerHardCapMs` + GUI 模式选择持久化 `modelPreference`），待 A 收口 + 三模式真实耗时实测后再做。
- **动机**：元宝专家模式曾因慢 + 卡 120s 默认硬上限拿不到完整结果（见 §18）。先抬高全局门禁作为低风险止血，减少截断概率；但**非根治**——专家模式极端情况仍可能超 180s 被截，根治靠 B 的分模式超时（专家模式配长、快速回答配短）。
- **改动范围（已提交）**：`DEFAULT_HARD_CAP_MS=180_000`；同步 6 处"默认 120000"注释（hardCap.ts / settings.ts / BaseWebChatAdapter.ts×2 / ResponseListener.ts×2）+ `src/debug/diag-hardcap.ts:44` 期望值 120000→180000；并同步文档当前默认声明（agent-integration-guide §硬上限、USER_MANUAL §9.2、decisions-log §11、groupA-test-matrix）以保 doc-consistency。逻辑零变更。
- **生效条件**：`WAIT_RESPONSE_HARD_CAP_MS` / `RESPONSE_HARD_CAP_MS` 为模块加载期冻结常量（根因②机制），改默认值后**必须重启 8787**（tsx 读活源码）才生效。验证：启动日志 `[diagnose] ... resolved hardCapMs=180000`。`data/settings.json` 未钉 `hardCapMs`（grep 确认），默认值即生效路径。
- **已知代价（对外契约）**：抬高全局门禁 = 改动对调用方的契约，任何调用方若自设 <180s 超时会在其处先失败；翠花 `curl` 无超时不受影响。§11 / agent-integration-guide 已同步将"调用方客户端超时必须 ≥180s"写入。
- **⚠️ 与 §18 关系**：§18 的"专家模式常 >120s 硬上限"分析基于**旧 120s 默认值**，仅作历史根因留存；本日默认值已上调至 180s，故该条"120s"不代表当前默认。
- **下一步（B，严守"先测耗时定数字→再改→diff"）**：真机 headed 实测元宝快速回答 / 深度思考 / 专家模式三模式真实 elapsed，用实测中位数定 `providerHardCapMs` 映射表，再出 redesign 真实 diff 走审查。

## 20. 元宝 pinModel 收口完成（2026-09-02，经独立 GitHub MCP 核验）

- **收口结论**：yuanbao `pinModel` 前向兼容降级 + `pinModelTrace` 跨 provider 写盘副作用收口，commit `0548b2fe68454aa6fb37d9fb08ef83ffa71387fa`（6 files changed, +543/-5）经独立核验，**正式记为完成**。
- **独立核验证据链（关键，本次过关的真正依据）**：Claude 使用**其自有 GitHub MCP 凭证**（非 work buddy 本机凭证）直接查询 GitHub API，确认：① `list_commits(master)` 返回的 HEAD 即 `0548b2f`；② `get_commit(full_patch)` 拉到的完整 diff 文件范围恰为 6 个（与 scoped 提交一致，无多无少）；③ 6 文件内容（含 4 个探针脚本全文、`BaseWebChatAdapter.ts` 三处 hunk）与 work buddy 之前贴出的"完整原文"逐字比对，零字符级出入；④ 三个应排除的无关文件（`docs/b-phase-yuanbao-mode-measurement.md` / `docs/cuihua-a-verify-test.md` / `verify-a-hardcap.ps1`）未出现在 GitHub 返回的 6 文件列表中。
- **不计入本次核验通过依据的项（如实留痕）**：work buddy 本机凭证对该私有仓返回 404（`list_commits`/`get_commit` 404、`get_file_contents` "could not resolve ref master"），其改用的本地 `git ls-remote` / `git fetch`+`FETCH_HEAD` blob 互证——因两者同源于本机 git 客户端，**不构成独立证据源**，仅作本机侧交叉参考，不计入"独立核验通过"的依据。
- **提交范围回顾**：`src/providers/BaseWebChatAdapter.ts`（L659 步3 trace 文案修正、L743 降级分支如实暴露 `switched`、L776 `pinModelTrace` 加 `AIRUNTIME_DEBUG!=='1'` 早返回）+ `docs/yuanbao-modelpin-closeout-report.md` + 四轮复跑脚本 `reprobe-yuanbao.bat`/`reprobe-modelpin.cjs` + 诊断遗留归档 `probe-yuanbao-modelpin.bat`/`.ps1`。`yuanbao.ts` 保持出厂默认不钉。
- **后续（2026-09-10 审计订正）**：GUI 元宝模式下拉 #161 **已落地** —— commit `c330fba`（2026-09-03）实现千问 / 元宝统一 GUI 模型·模式下拉（`src/gui/renderer.ts` 含 `yuanbao: ['快速回答','深度思考','专家模式']` 与 `qianwen: ['快速','思考研究']`）。本句「仍独立任务，本次未建」是 2026-08-29 closeout 时的旧结论，**现已过时，勿再引用**。
  - **#161 真正残留的子项**：仅 `captureMode` 的 boot 期回灌（见 §23，独立任务未做）；modelPin 的 boot 回灌已随 #161 一并补齐。
- **（订正注 2026-09-03，见 §22.2）**：元宝 baseline「0 字节」曾在本收口脉络被当作「pinModel 未被调用」旁证（实际载于 `docs/yuanbao-modelpin-closeout-report.md` §5.3 注，非本条目正文）。经 §22 实机重跑证实该 0 字节系探针 off-by-one 切片假象——pinModel 实际被调用、基类守卫 `if(!optionText)` early-return 写 1 行「未配置→跳过」后被切片吃光。原「0 字节=未调用」解读撤销，元宝 baseline 行为判定为「调用后守卫跳过」（预期、正确）。本条目仅作交叉订正锚点。

---

## 21. 千问 modelPin override 收口（2026-09-03，**已达收口标准**：模式/模型/默认三路径均真机后置校验闭环）

- **决策来源**：Silver 2026-09-02 拍板「给国内版千问也做成元宝这个样子」——千问 provider 发送前钉模式（避免继承非默认慢速模式「思考研究」）+ 前向兼容降级。依据《千问模型及模式切换结构报告》（2026-09-02 探针实跑）。
- **结构根本差异（决定不能照搬元宝基类）**：千问**模型/模式是两套独立控件、无 portal 浮层**，均为内联 Radix 菜单——模型=`DIV[aria-expanded]:has-text("Qwen")`→`role=dialog`→`div.group.bg-capsule`；模式=底部胶囊 `BUTTON:has-text("快速")`→`role=menu`→`div[role=menuitemcheckbox][data-state]`（Radix **Checkbox**，非元宝 menuitemradio）。元宝是「模型→portal→模式 radio 两级联动」。→ 千问必须**专属 override**。
- **代码改动（已提交 9297ae6，TSC_EXIT=0）**：
  - `src/providers/BaseWebChatAdapter.ts`：2 处 `private→protected`（pinModel / pinModelTrace；`scanKeywordNodes` 经全量 grep 核验千问未引用、保持 `private` 未放宽），**零逻辑变更**，使其余 6 家 provider 继承行为不变、仅放开千问 override 能力。
  - `src/providers/qianwen.ts`：新增 `pinModel` override（v6：模型效果驱动候选链 + 后置校验 M，去 `aria-expanded` 依赖；模式后置校验 A/B/C）+ `import type { Page }`；`CONFIG.modelPin = { optionText: '快速' }`（出厂默认钉快速，模型不钉，探针脚本注入 + 收尾必还原）。
- **功能正确性 = 铁证已坐实（独立于代码版本）**：Silver 目测四轮「已完成思考」行为矩阵——思考研究场景（磁铁/指南针/呼气白雾）均出现「已完成思考」（快速模式专属行为产物），baseline（无 modelPin）不出现 → **千问 modelPin override 功能本身正确、一直生效**。该证据不依赖 v1–v4 任何一版的代码上报，是功能层结论。
- **v1–v6 暴露的「30s 空等 / 假阳性 / 假阴性 / 模型静默降级误读持久化」全部是代码层判定错误，非功能缺陷**（详见 `docs/qianwen-modelpin-closeout-report.md` §2 + `2026-09-03.md`）。六版迭代提炼出跨任务方法论教训：① 空 catch 是证据杀手；②「动作已执行」≠「效果已达成」（切换类必须后置校验）；③ 单路径校验失效即全盘无法定论；④ 选择器不得硬编码「会随状态变化的值」（如当前模式名，v3 因此把成功读成失败）；⑤ 选择器不得依赖「会缺失的状态属性」（如 `aria-expanded` 折叠态，v6 因此静默降级 + 误读持久化报成功）。
- **v5/v6（当前实现，tsc=0）**：模式触发器 v5 改**效果驱动候选链**（候选→可见性检查→点它→以「是否真展开出 menuitemcheckbox」为采用标准），根治 v4「盲取第一个命中隐藏按钮」；模型触发器 v6 同样改效果驱动候选链（去 `aria-expanded` 依赖），根治 m1 二次跑暴露的「折叠态缺失→静默降级 + 误读持久化报成功」假象。后置校验 A/B/C（模式）/ M（模型）全部失败落盘。v5/v6 只修正**上报准确性**（让 `switched` 判定真心反映模式/模型是否真变）。
- **收口缺口（已全部关闭，2026-09-03）**：① 模型切换成功路径 → 用 m1（`model:'Qwen3.6-Flash'`）真机闭环，**后置校验 M 读回 Qwen3.6-Flash=期望（此读回成功为自包含硬事实）**；「真实切换（非误读持久化）」依据 `model-pin.log` L205（曾点击设为 Qwen3.8-Max）/ L219（m1 前 17 分钟独立读回当前=Qwen3.8-Max 且无介入切换操作）跨文件推断，强度**低于**模式 A/B/C 三项自包含校验——报告 §缺口①与 §21 均已据实区分，未与 M 读回成功混同为同等强度；② v5/v6 确认运行 → a2（模式，A/B/C 全过）+ m1（模型，M 通过）+ baseline（默认快速生效）三轮均 Silver 本机 headed 跑通，429 已于 2026-09-03 14:22:41 UTC+8 解除。
- **后续（收口后）**：① 本任务与探针脚本、`docs/qianwen-modelpin-closeout-report.md` 已于 2026-09-03 随 commit 9297ae6 提交，经 Claude 逐字核验 `git show` 后由 Silver 签字推送；推送后由 Silver 自有 GitHub MCP 独立核验（类比 §20）；② GUI 千问 + 元宝统一下拉框（类比 #161）已与用户约定「千问收口即启动」，独立任务；③ 元宝 baseline 解读订正**不挂在本条目下**，作为独立任务由 Silver 另决（amend / 新 commit）。⚠️ 新增关联线索见 §22：探针 off-by-one 可能才是元宝 baseline 0 字节真因，复核时勿漏。

---

## 22. 探针 off-by-one bug 与元宝 baseline 0 字节解读的潜在关联（2026-09-03，独立任务线索）

- **发现来源**：千问收口探针脚本 `reprobe-qianwen-modelpin.cjs` 的 `save` 命令自带一段自查注释，主动交代了一个 off-by-one bug：`lineCount` 用 `fs.readFileSync(pinLog).split('\n').length` 统计「注入前行数」，`split('\n')` 会把文件**末尾换行符**算成 1 个额外的空串元素 → 复原出的 `before` 起点比真实值多 1 → `all.slice(before)` 从错误索引开始，**吃掉每个场景的第一条 trace**。
- **实测后果（脚本注释自陈）**：a5 丢「千问.目标模型=不存在X」、a1/a2 丢「千问.未指定 model → 跳过模型切换」、baseline 丢「modelPin 未配置 → 跳过」——**baseline 因此变成 0 字节**，被误读成"pinModel 未被调用"（实为调用后立即 return）。该 bug 已在 v6 探针里修复（`before = length - 1`）。
- **⚠️ 与元宝 baseline 0 字节的同源关联（关键线索）**：元宝收口（§20/§21 脉络）的探针脚本 `reprobe-modelpin.cjs` 同样采用 `split('\n').length` + `slice(before)` 的「注入前/后切片」机制。**若其 `save` 逻辑与千问同源（高度可能，两段脚本结构一致），则元宝 baseline 那次 0 字节，极可能也是这个 off-by-one 把全部 trace 吃掉所致，而非「pinModel 根本没被调用」**。
- **对既有解读的影响**：本收口脉络中对"元宝 baseline 0 字节"的解读（报告 §5.3 注、§21 后续③均援引其为"独立任务"）其旁证可信度**因此存疑**，须重新审视——不能排除"实际上 pinModel 调用了、只是切片把日志吃光"的可能。
- **处置（独立任务，不挂本次收口）**：本发现作为**线索**移交"元宝 baseline 解读订正"独立任务（§21 后续③），后续处理该任务时**必须一并复核 `reprobe-modelpin.cjs` 的 `save`/切片逻辑**，确认元宝 baseline 0 字节的真实成因后再下定论，勿直接采信"pinModel 未调用"的旧解读。
- **诚实留痕**：本条目不改写 §20/§21 任何结论（保持历史原貌），仅追加线索供独立任务消费；若独立任务复核后证明确属同源 bug，由该任务以新 commit 修订相关措辞。

### 22.1 代码比对 + 修复（2026-09-03 收口后，已做；**最终结论待真机重跑实证**）

- **代码逐行比对（已做，结论=同源同构）**：`reprobe-modelpin.cjs`（元宝）与 `reprobe-qianwen-modelpin.cjs`（千问）的 `save` 切片逻辑**除一处外完全相同**：
  - 两者 `lineCount` 定义相同：`fs.readFileSync(f,'utf8').split('\n').length`（末尾换行多算 1 行）；
  - 两者 `inject` 都把膨胀后的计数写入 `beforeFile`；
  - 两者 `save` 都用 `all.slice(before)` 切片；
  - **唯一差异**：千问版 `save` 的 `before` 已加 `- 1`（`Math.max(0, ... - 1)`，`1b7ae5f` 引入的修复），元宝版 `save` 的 `before` **仍是裸 `parseInt(...)`、无 `- 1`**。→ 元宝版就是千问版的「修复前」形态，off-by-one bug 在元宝探针中**客观存在**。
- **元宝 baseline 真实行为（读代码确认，非推测）**：`yuanbao.ts` 的 `CONFIG` **无 `modelPin`**（L58 注释「出厂默认不钉：本处不写 modelPin」），且 yuanbao **未 override `pinModel`**（grep 仅命中注释）→ 继承 `BaseWebChatAdapter.pinModel`。故 baseline 跑 `/run` 时：基类守卫 `if (!optionText)` **会触发、写 1 行「modelPin 未配置 → 跳过」后立即 return**。→ §20 当年把「元宝 baseline 0 字节」解读为「pinModel 根本没被调用」**与代码事实不符**：pinModel 实际被调用、守卫 early-return，唯一的 1 行 trace 被 off-by-one 切光 → 0 字节。这与 §22 原假设的「切片假象」方向一致。
- **已落修复（未提交，待重跑证据 + review）**：`reprobe-modelpin.cjs` 的 `save` 已加 `- 1` 并对齐千问版同源注释，`node --check` 通过，diff 仅 `before` 一行 + 注释、零其他改动。修复后脚本已在工作树，供 Silver 本机重跑使用。
### 22.2 实证结果（2026-09-03 本机 headed 重跑，CONFIRMED）

- **重跑证据**：Silver 2026-09-03 14:17 本机 headed 执行 `reprobe-yuanbao.bat baseline`（修复后脚本），`data/debug/model-pin.baseline.log` 真实内容（UTF-8 正常，终端乱码系 GBK→UTF-8 误显）：
  `[2026-09-03T06:16:58.306Z] modelPin 未配置 → 跳过(默认:打开即输入发送,不定义模型/模式)`
  与 `BaseWebChatAdapter.ts:276` 守卫 trace **逐字一致**。
- **结论**：baseline `/run` 时 `pinModel` 确被调用，基类守卫 `if (!optionText)` 触发、写 1 行「未配置→跳过」后 return。旧「元宝 baseline 0 字节 → pinModel 未被调用」解读（载于 closeout report §5.3 注、§21 后续③援引）**系误读**；真实为「调用后守卫跳过」（预期、正确）。
- **修复验证**：重跑日志 `## saved 2 new lines -> model-pin.baseline.log` 中「2」= 1 行真实 trace + 1 行 `split('\n')` 末尾空串 artifacts，证明 `- 1` 修复使 `slice(before)` 从正确起点切、保留该 trace；反之无修复时 `before` 多 1 → `slice(1)` 吃掉唯一 trace → 0 字节（即当年假象成因）。
- **`dbg` 提取「0 modelPin lines」说明（不抵消结论）**：该步骤读 `TEMP/airuntime-probe.<sc>.log`（Playwright 代理临时日志），与承载 pinModelTrace 的 `model-pin.log` 为两条独立管线；其 0 命中不影响 §22 结论——权威证据 `model-pin.baseline.log` 已含守卫 trace。
- **§22 原假设 CONFIRMED**：`reprobe-modelpin.cjs` off-by-one 与千问版同源同构，确为元宝 baseline 0 字节真因，非「pinModel 根本没被调用」。
- **诚实留痕 / 处置**：本条目不改写 §20/§21 历史正文（保持原貌）。§22.1 原「§20 当年把 baseline 0 字节解读为未调用」归因措辞欠准确——§20 正文并未直述该解读，误读实际载于 closeout report §5.3 注；已在 §20 加交叉订正锚点（§20 末尾「订正注 2026-09-03」）。报告 §5.3 同源措辞留作后续小 commit 订正（可随 #161 一并处理）。

---

### §23 captureMode 同源「boot 期无回灌」缺口（2026-09-03 #161 规划顺带发现，留作独立任务）

- **发现背景**：规划 #161（千问+元宝统一 GUI 模型/模式钉选）时确认 `applySettings` 仅由 HTTP PUT 触发（`RuntimeHttpServer.ts:143`），全树 grep 无 boot 期回灌点。#161 已决定**顺带补 modelPin 的 boot 回灌**（Core 初始化、providers 加载后遍历 `settings.modelPin` 回写 `adapter.config.modelPin`）。
- **同源缺口（captureMode）**：`captureMode` 走完全相同的 `applySettings` / `adapter.config.captureMode` 范式，**同样无 boot 期回灌**——settings.json 里设的 captureMode 重启后会失效、回落代码默认 `CONFIG.captureMode`。与 modelPin 是同源设计缺口。
- **处置（独立任务，不挂 #161）**：本次 #161 **只补 modelPin 的 boot 回灌，不顺手修 captureMode**——避免 scope 蔓延，也明确记此缺口防遗忘。captureMode 的 boot 回灌留作后续独立任务（届时可与 modelPin 回灌共用一处初始化逻辑一并补）。
- **状态（2026-09-10 已实现）**：`captureMode` boot 回灌**已补齐** —— 在 `src/core/RuntimeCore.ts` 的 `register()` 内、与 modelPin 回灌**同一处初始化逻辑**中，按本条当初的建议一并补上：
  ```ts
  const storedMode = this.settings.captureModeFor(adapter.config.name);
  if (storedMode) {
    adapter.config.captureMode = storedMode;
  }
  ```
  自此 settings.json 里设的 captureMode 不再「重启即回落代码默认 `CONFIG.captureMode`」。`tsc --noEmit` EXIT=0。
  - **行为边界（须留存）**：回灌只对**显式持久化过**的 provider 生效（`captureModeFor` 返回 `undefined` 时不覆写，保持代码默认）；§7「gemini 不设 captureMode」的约定因此不受影响 —— 除非用户在 settings.json 显式为 gemini 设值，那属用户显式意图，理应生效。
  - **待真机验证（诚实留痕）**：本次仅完成代码改动 + 类型检查，**未经真机重启复验**。复核路径：settings.json 设某 provider 的 captureMode → 重启 Core → 读 `/api/settings`，确认该 provider 的 `captureMode[].source === 'settings.json'` 且 `value` 与设定一致（重启前同上，对比「重启后是否回落」即本修复的验收点）。
- **诚实留痕**：本条目仅作 gap 记录，不改写任何既有结论。

---

### §24 #161「不钉」语义按 provider 出厂默认区分（2026-09-03 审查发现，措辞级修复）

- **发现问题（Claude 审查指出，已核实）**：`qianwen.ts:58` 出厂默认 `modelPin: { optionText: '快速' }`（安全钉选，防继承 storageState 慢速模式）；`yuanbao.ts` 出厂**无** modelPin（=不钉）。`applySettings` 的「不钉」分支 `adapter.config.modelPin = undefined` + `setModelPin(null)` 删 key，仅对出厂=不钉的 provider（元宝）等价于「还原出厂默认」；对千问则**当次关掉安全钉选、重启又被 CONFIG 复活快速**，且原 UI 文案「不钉(出厂默认)」对千问是错的。
- **产品决策（Silver 拍板，选方案 2=仅改措辞）**：保留「删 key → 回落 CONFIG」语义（不碰 boot 回灌），仅把「不钉」哨兵项文案按 provider 出厂默认区分：
  - 元宝（出厂=不钉）→ `不钉(出厂默认)`；
  - 千问（出厂=钉快速）→ `不钉(回落出厂默认·快速)`。
  - index.html 说明同步改为「「不钉」= 还原该 provider 出厂默认（元宝=不钉，千问=钉快速）」。
- **已知遗留（接受，非 bug）**：千问选「不钉」当次 `modelPin=undefined`（钉选关）、重启回落 CONFIG 快速（钉选开）。这是「删 key=回落出厂」语义的固有表现，因产品认定「千问默认钉快速」是正确设计、用户不应能 GUI 持久关闭该安全钉选，故不修。文案已如实告知「回落出厂默认·快速」。
- **诚实留痕**：本条目不改写 §22/§23；属 #161 设计语义澄清。

---

## 25. #193 元宝联网搜索捕获完整性（2026-09-09 受控验证，记为预期行为）

- **背景**：#188/#166 收口（commit `2dbb95d`，2026-09-07）后，推进 #193「元宝联网搜索只抓开场白」。
- **受控实证（2026-09-09，`AIRUNTIME_DEBUG=1`，`run --headed`，每次全新唯一提示词）**：
  - **快速回答模式**（settings 钉 `{optionText:"快速回答",model:"Hy3"}`）：`netText=present len=1415`，最终 1053 字完整答案（IMF 2026 通胀率表格 + 18 国数据 + `[citation:N]` 引用）。
  - **专家模式**（`set-pin yuanbao Hy3 专家模式`，钉选成功 `切换结果=成功 当前模型=专家模式`）：`netText=NULL`（专家模式 SSE 流 `result.text` 为空），`matched=1 @29.6s`，靠 **DOM/剪贴板兜底路径**拿到 2567 字完整长答案（2025 图灵奖全章节）。
- **结论**：两次均**完整捕获**，`#193「只抓开场白」未复现** → 记为**预期行为，不开 bug issue**。原现象疑为更早某次特定场景（答案极短或含实时搜索中间态）的偶发体感，非捕获逻辑缺陷。
- **关键发现（非当前 bug，属潜在脆弱点）**：专家模式下 `netText=NULL`，捕获**完全依赖 DOM/剪贴板兜底**；`ResponseListener` 对专家模式 SSE 流的 `text` 提取不可靠（流已 `matched` 但 `result.text` 为空）。一旦该兜底路径未来失效，专家模式将直接漏答——属**单向依赖脆弱性**，非当前缺陷。
- **后续处置**：① 本结论写入决策记录（本条）；② 开 hardening issue 强化 `ResponseListener` 对专家模式 SSE `text` 提取（降低对 DOM 兜底的单向依赖，见 §25.1 / 下方新建 issue）。
- **证据**：`data/debug/run-yb-search-fast.txt`、`data/debug/run-yb-search-expert.txt`（`AIRUNTIME_DEBUG=1` 落盘，已逐字核验）。

### §25.1 专家模式网络流 text 提取 hardening（issue #1，2026-09-09）

- **问题（已推翻原假设，2026-09-09 v4 harness 实证）**：专家模式 `netText=NULL` 并非 `ResponseListener` 对 SSE 流的聚合/解码失败——v4 harness（`capture-yuanbao-frames-v4.ts`，复用 `decodeBodyBuffer`）实测答案**完整存在于** `POST /api/chat/...` 网络流中（`deepSearchAgent:170` 帧、`deepText字数=1204`）。真正根因在 `yuanbaoContentExtractor`：原仅认 `type==='text'` 的 `msg` 字段，对专家模式 `{"type":"deepSearchAgent","contents":[{"type":"text","text":"<增量>"}]}` 帧返回 `null` → 整条流 `text` 聚合为空。属「字段不匹配」而非「流损坏」。
- **目标**：在 `ResponseListener`/解码路径强化专家模式 SSE 流的 `text` 提取（如逐帧 `data:` 解析、CP1252 还原、多分片拼接），使 `netText` 在专家模式下也能可靠非空，形成「网络 + DOM 双活」而非「DOM 单点兜底」。
- **验收**：专家模式 run 后 `captureAnswer` 日志 `netText=present len>0`（不再 NULL），且与 DOM 正文相似度合理。
- **关联**：与 §2（CP1252 `decodeBodyBuffer`）、§18（专家模式超时/结构差异）同源；本 issue 不解决超时，仅解决「流匹配到但 text 提取为空」。
- **状态（2026-09-09）**：**已实现并验证** → 修复落点 `src/network/protocols.ts` 的 `yuanbaoContentExtractor`（扩展同时处理 `text` 与 `deepSearchAgent`，按 `contents[].type==='text'` 取 `text` 增量，排除 `title` 等步骤噪声；tsc EXIT=0）。验收（专家模式 run，每次全新唯一提示词）：短答案 `netText=present len=231 相似度=100.0%`、长答案 `netText=present len=3011 相似度=63.8% complete=true matched=1`——长短场景 `netText` 均可靠非空，达「网络 + DOM 双活」目标，消除对 DOM 兜底的单向依赖。issue **[lff231118/ai-runtime#1](https://github.com/lff231118/ai-runtime/issues/1)** 可关闭。本 decision-log §25.1（状态更正）+ §26 与 protocols.ts 修复同批待 review-first 签字后 commit。

---

## 26. #192 元宝附件内联（2026-09-09 拍板：A 关，维持现状）

- **问题来源**：#189 派生的独立任务。元宝联网搜索后在回复气泡「外」自动生成 `.md`/`.csv` 文件附件（如「AI编程助手工具对比报告.md」数千字 + 数据 csv）。ai-runtime `/run` 当前两条捕获路径——① 点 `[aria-label="复制"]` 读剪贴板（元宝复制按钮只含气泡正文）；② fallback 取 `.hyc-content-md-done` 容器 `.innerHTML` 转 markdown（该容器是正文块，文件卡片在其外）——均不触达附件卡片。全仓 grep `attachment`/`.csv`/`.md`/下载卡片 = **0 处逻辑** → `/run` 返回的 `text` = 气泡内 markdown 摘要，附件完整内容交付不到。此非 bug，是 2026-09-07 经用户确认的设计能力边界（`investigation-189-bcd-yuanbao-search.md` §8–§9 代码实证）。
- **拍板（2026-09-09）**：**A 关 —— 维持现状，不内联附件**。`/run` 维持只回气泡摘要文本（含价格表、人群选型、五层工作流、合规建议、「三个坑」等核心信息，调用方翠花已够用），**不做**附件抓取。A 不等于丢信息：摘要里翠花决策所需核心信息本来就在气泡中，差异仅在「是否额外抓附件原文件」。
- **为何不选 B 开**：B 开需逆向元宝 UI 内部文件组件（`page.on('download')` 实测 **0 事件**，内容未必全在 DOM，可能仅预览片段）+ 改动 `/run` 返回契约（新增 `attachments:[{filename,content}]` 字段，影响翠花调用方），投入产出比低、回归面大。B 开内部还有「内联进 `text` vs 独立 `attachments` 字段」再分叉。
- **后续处置**：B 开作为**低优先 enhancement 挂起，不建 issue**（用户未要求），待真有「必须取附件原文件」需求再评估；届时需先定「内联 / attachments 数组」二选一。本决策**不引入任何代码改动**。
- **状态（2026-09-09）**：仅决策记录变更，零代码改动；与 §25/§25.1 同批待 review-first 签字后 commit。
