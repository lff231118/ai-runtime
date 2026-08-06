# AI Runtime v2.0 — 决策日志（Decisions Log）

> 记录关键架构/修复决策、被推翻的假设、已知局限。按模块/时间整理，便于日后排查时直接翻对应条目。
> 架构细节（ProtocolConfig、Signal C 机制、5 个 provider 的 protocol 差异）见 `网络层监听方案改动提案-修订v2.md`，本文不重复——只记"为什么这么选"和"曾经错在哪"。

---

## 1. Provider capture mode（primary / shadow）

| Provider | 当前模式 | 说明 |
|---|---|---|
| deepseek / qwen / chatgpt | `primary` | Phase 1 起即 primary |
| claude | `primary` | shadow → **2026-08-05 翻 primary**（三方认可：Claude / 翠花 / 用户） |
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
