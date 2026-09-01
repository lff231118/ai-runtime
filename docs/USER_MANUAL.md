# AI Runtime 使用手册（v2.0 · 暗紫 GUI 版）

> 面向操作者 / 接手者（翠花及后续维护者）。
> 本文基于 `master = bd87430`（含 2026-08-29 暗紫主题 GUI 重设计 + 2026-08-31 qianwen/yuanbao「已过期」假阳性修复）。
> 风格：先讲怎么用，再标 **⚠️ 易踩坑** 和 **⚠️ 易混淆**——这两类是本手册重点，请特别留意。
> 架构/决策细节见 `docs/decisions-log.md` 与 `docs/evidence/`。

---

## 0. 一句话定位（先建立心智模型）

AI Runtime 是一个 **Browser Runtime**：用 Playwright/Chromium 把 7 家 AI Web（qwen / deepseek / gemini / claude / chatgpt / qianwen / yuanbao）变成可被外部统一调用的执行节点。

**它是传输层，不是智能层**——它不生产任何回答，只负责「把你的 prompt 投到对应网页、把网页里的回答抓回来并归一化」。所有"回答内容"都来自对应 AI 官网本身。

---

## 1. 怎么启动（⚠️ 易混淆：启动 ≠ 重建）

- **日常使用**：直接双击 `AI Runtime.exe`（在 `release/win-unpacked/` 目录里）。**不需要 CMD、不需要任何命令、不需要代理前置**。双击即用。
- **只有在源码被改过之后**才需要重建（见 §10）。
- ⚠️ **易踩坑**：你磁盘上的 `AI Runtime.exe` 是「某次打包」的产物。如果你改了 `src/gui/*` 或 `src/*` 但**没重建**，GUI 还是旧样子。**看不到新界面 = 没重建，不是代码没改。**
- ⚠️ **易混淆**：`pack` 命令单独跑**不会重编源码**（它只打包已有的 `dist/`）。所以必须 `preelectron && pack` 连跑；只跑 `pack` 会打出**陈旧的 dist**（这是反复踩过的坑）。详见 §10。

---

## 2. 界面总览（暗紫 GUI）

布局 = **左侧固定导航栏（236px）+ 右侧独立全页**。四个导航项，点哪个就**整页切换**显示哪个，**互不堆叠**（不是旧版的三栏并列）。

| 导航项 | 内容 |
|---|---|
| **控制台**（默认页） | 浏览器启/停控制 |
| **在线状态** | 各 provider 登录态卡片 |
| **操作日志** | 服务日志 + 本地操作日志（按类型过滤） |
| **设置** | 代理、调试日志、各 provider 捕获模式 |

**侧边栏最下方**是常驻状态条：Core 服务连通状态点 + 文字 + 端口 + 「重新检测」按钮 + 状态流重连徽标。

> 配色：背景暗紫径向渐变，主操作按钮品红渐变（`#e91e8c→#c2185b`），卡片半透明暗紫。状态点：绿=在线、红=已过期、灰=未登录。

---

## 3. 控制台页

「浏览器控制」面板：

- **状态文字**：`浏览器未启动` / `正在启动浏览器…` / `浏览器运行中（常驻 headed）` / `正在停止浏览器…`。
- **启动** 按钮：拉起 headed Chromium（默认屏幕外，见下）。
- **停止** 按钮：⚠️ 点击会弹**二次确认**——「停止浏览器可能会中断正在进行的 CLI 请求」。停止会中断正在跑的外部调用（已知限制），不是随手无后果的动作。
- **屏幕外启动** 勾选框（默认勾选）：浏览器是**真实 headed**（真实渲染、真实登录态），只是窗口被移出屏幕、你看不见。偏好存 localStorage，取消勾选就能看到窗口。

⚠️ **易踩坑（最常被忽略）**：外部程序通过 HTTP 接口触发 `/run` 调用，**依赖浏览器已经「启动」**。GUI 自己**不会自动起浏览器**。没点「启动」就调 CLI → 必然失败。每次开程序后要先用「启动」拉起浏览器，再做其它事。

---

## 4. 在线状态页（provider 卡片）

每个 provider 一张卡片，结构从上到下：

**头部**：状态点（绿/红/灰）+ 名称 + 状态文字（在线 / 已过期 / 未登录）+ **捕获模式徽标**（只读，如「主(网络权威)」「影子(选择器权威)」）。

**操作按钮区**（三颗）：
- **登录 / 重登**：弹出 headed 浏览器让你手动登录。登录中显示「登录中…」并禁用。
- **我已登完·保存**：手动确认保存登录态。后端会先跑 `checkSessionValid` 终检，**失败不写盘并给出 reason**。
- **刷新登录态**：轻量探测（`server /refresh`），不弹新浏览器。

⚠️ **易混淆**：「登录」和「重登」是**同一个按钮的两种文案**——provider 状态为 `online` 时显示「重登」，其它状态显示「登录」。不是两个独立按钮。

⚠️ **易踩坑**：登录是**你在弹出的浏览器里手动操作**，程序只负责弹窗和保存。等你在网页上登完，必须回来点「我已登完·保存」（或等登录流程自动检测通过），否则登录态**不会落盘**。

---

## 5. 操作日志页

- 顶部一排分类 chips：**全部 / 调用 / 登录 / 系统 / 本地 / 细节 / 错误 / 其他**，点击过滤。
- 下方日志流（来自服务 SSE `/api/stream/logs`）：每条带 `时间戳 + 类型 chip + 文本`。

⚠️ **易混淆**：这里混了**两类来源**——
1. Core 服务自身日志（`call`/`login`/`system`/`error`/`detail`…）；
2. **本地 GUI 操作**（`type=local`，你点按钮的记录，也自动落盘）。
两者同一视图、靠 chip 区分。排查时别把"自己刚点的操作"当成"服务端报错"。

---

## 6. 设置页（⚠️ 易踩坑最多的地方）

| 字段 | 说明 | 注意 |
|---|---|---|
| **代理** | 填 `http://127.0.0.1:7897`（或其它）。占位符已提示「改后需重启」 | ⚠️ 改后**必须点「重启浏览器」才生效**。只填不重启 = 没生效 |
| **代理绕过** | 默认 `localhost,127.0.0.1,*.local`，一般不用动 | — |
| **调试日志** | 勾选开详细日志 | 重启程序后持久 |
| **捕获模式（每 provider 下拉）** | `off` / `影子(选择器权威)` / `主(网络权威)` | ⚠️ 改完**下次对话生效**，不是即时 |

- **保存设置** 按钮：PUT 保存。代理类改动保存时状态栏会黄字提示「代理需重启浏览器生效」。
- **重启浏览器（应用代理）** 按钮：⚠️ 点击会二次确认「重启会中断正在进行的任务」。

⚠️ **易踩坑**：把 **gemini** 的捕获模式设为 `primary` 会弹**二次确认**（警告 Google 风控 429）。**默认不要动 gemini**，它保持 shadow 是有意决定（见 §9.1）。

⚠️ **易混淆（重要）**：在线状态页的捕获模式是**只读徽标**；设置页的才是**可编辑下拉**。两处不是同一个控件——设置页改了之后，要等下次对话快照刷新，徽标上才会反映新值。别以为"设置里改了徽标没变 = 没保存成功"。

---

## 7. 核心概念：捕获模式 primary / shadow（⚠️ 最易混淆的一节）

这是整个项目最关键、也最容易被理解错的概念，务必读透。

- **primary（主 · 网络权威）**：以**网络层抓到的响应文本**为准。
  当前为 primary 的 provider：**claude / deepseek / qwen / qianwen / chatgpt / yuanbao**。
- **shadow（影子 · 选择器权威）**：以**网页 DOM 用选择器读到的文本**为准。
  当前只有 **gemini**。

**为什么分两种？** 网页渲染时 DOM 文本和真实网络流可能有差异（artifact、格式标记等）。primary 更"原汁原味"且包含 markdown 格式；shadow 更贴近"你眼睛在网页上看到的"。两者是不同取舍，不是"哪个更好"。

⚠️ **易踩坑**：翻 primary 后，输出会从纯文本变成**带 markdown 格式的文本**（含 `**粗体` / `# 标题` / 列表）。这是**信息量增加，不是丢失**，与 deepseek/qwen/chatgpt 翻 primary 时一致。下游若只想要纯文字，需自己做 render 或 strip。

⚠️ **易踩坑（artifact 占位符）**：某些 provider 在长输出时会生成**文档/视频卡片占位符**，代码层统一识别 **4 类**（千问 `[(doc_common_card_N)]` / 千问视频 `[(video_note_list_N)]` / 元宝 `[](@replace=N)` / 元宝 `[](@mark_underline=N)`），例如：
- qianwen：`[(doc_common_card_1)]`（Word 文档卡片）、`[(video_note_list_N)]`（视频笔记卡片）
- yuanbao：`[](@replace=N)`（引用占位符）、`[](@mark_underline=N)`（引用标注）
primary 模式下的 `postProcess`（`stripArtifactReferenceTokens`）已**统一 strip** 这四类占位符（代码层防御，经注册表 `ARTIFACT_PATTERNS` 管理；翠花 2026-08-30 实测新增 video_note_list / @mark_underline 两类）。如果偶发还看到残留，先想到"是不是进了文档卡片场景"，**不是协议坏了**。

⚠️ **易混淆（极重要）**：`qwen` 和 `qianwen` 是**两个完全不同的 provider**！
- `qwen` = 通义千问（通用/国际版）
- `qianwen` = 千问**国内版双域名**
两者都是 primary，但代码文件不同（`qwen.ts` vs `qianwen.ts`），协议 host 也不同（qianwen 的捕获 host 是 `chat2.qianwen.com`，落地/登录入口是 `www.qianwen.com`）。**别把它们当成同一个 provider 去排查。**

---

## 8. 7 家 Provider 格局（⚠️ 是 7 家，不是 6 家）

| Provider | 模式 | 备注 |
|---|---|---|
| `claude` | primary | 2026-08-05 修完 CP1252 双重编码后翻 primary |
| `deepseek` | primary | Phase 1 起即 primary |
| `qwen` | primary | 通义千问（通用/国际） |
| `qianwen` | primary | 千问国内版双域名（**注意不是 qwen！**） |
| `chatgpt` | primary | — |
| `yuanbao` | primary | 2026-08-29 翻 primary |
| `gemini` | shadow | **有意保留**（Google 风控），见 §9.1 |

> 总数 = 6 primary + 1 shadow = **7 家**。

---

## 9. ⚠️ 已知边界 / 移交须知（主动决定不做，不是缺陷）

以下两项是**有意识的取舍**，不是功能缺陷，请勿当作待办去补：

### 9.1 gemini 维持 shadow（决策，非 bug）
- 原因：Google 网络风控不确定性（曾撞 `429` / `ERR_CONNECTION_CLOSED`），属**出口 IP 信誉问题、非代码缺陷**。为其卡住整个项目进程不划算。
- gemini 登录态失效时，`sessionValid=false` 有**三种并列读法**，均未 100% 排除：
  - (a) 真过期 / 未登录；
  - (b) 在线探测误判（2026-08-31 修缮 #110 后 qianwen/yuanbao 的水合假阳性已修；但 qwen/gemini 仍受 `hasVisibleLoginButton` 把非登录元素误判为登录按钮影响，见 decisions-log §17）；
  - (c) 出口 IP 触发风控（含沙箱环境）。
  消除歧义需 re-login gemini 复测——属独立维护项，非代码缺陷。

### 9.2 元宝「深度思考 / 专家模式」守卫未验证 + 持久化超时（已修复并实机验证）

> 标题保留"守卫未验证"是因 §18 修复只**规避进入**专家模式，未验证 `yuanbaoContentExtractor` 在专家/深度思考模式下的 type 守卫有效性。

- 元宝 UI 实证（2026-08-31/09-01 headed 截图 + dump）：输入框上方是**两类互不相同**的控件——
  - **①「模型」下拉（`快速回答 ▼`）**：选项 = `快速回答` / `深度思考` / `专家模式`（同级；`专家模式` 即 agent 调元宝超时 bug 的根源）。
  - **②「任务模式」pill 栏**：`AI 生图` / `写作` / `解题` / `深度研究` / `PPT 生成` / `数据分析` / `金融理财` / `更多`。
  - ⚠️ **「深度思考」（①内）≠「深度研究」（②内）是两套正交维度**，命名相近极易误判。
- `yuanbaoContentExtractor` 用 `type==='text'` 守卫排除思考/检索帧，但该守卫对**深度思考/专家模式**的帧结构是否有效，**未经实机验证**（仅推理正确排除）。
- **⚠️ 持久化专家模式致超时（2026-08-31 修复，见 decisions-log §18，已实机验证 L1+L2）**：若该偏好被写进 `data/sessions/yuanbao.json`（保存登录态时恰在专家/深度思考模式），之后每次 /run 都继承 → 慢且易超 180s 硬上限拿不到结果。修复：`yuanbao.ts` 启用 `modelPin: { optionText: '快速回答' }`，**发送前 best-effort 钉回快速回答**（文本定位「模型」下拉，只在模型域操作、永不误点任务 pill；找不到/已是对的模式则静默跳过）。L2 反向验证已确认点击切换链路真实可用。
- **触发重测的先决条件**：若未来 (a) Runtime 增加了预设对话模式能力（如自动选深度思考），或 (b) 元宝把默认策略从「快速回答」改成「深度思考」，或 (c) `modelPin` 因 UI 改版失效未能切回 → **必须重新跑此项验证**，不能默认"当初测过"。
- 排查元宝异常输出时，应**首先想到"可能进了深度思考/专家模式、type 守卫未拦截"**，而非从头查协议端点。

### 9.3 #110 `openNewChat` 30s 残留（N=1 沙箱，未实锤）
- `openNewChat` 的 `waitForSelector` 仍是裸 `timeout:30000`（自初始 commit 起从未改动）。`sendPrompt` 的 60s 修复（`e431c8a`）**只覆盖 sendPrompt**，不覆盖 openNewChat。
- 真机复测（沙箱、样本量 **N=1**）在有效 session 上 openNewChat 为 6.9s / 11.7s，**未撞到 30s**；gemini 撞 30s 但 `sessionValid=false`（属 §9.1 真过期侧，非水合残留）。
- 结论保持「**未实锤、暂不处理**」的 hedge。**这不是"已修复"，是"这次没撞到"。** 间歇性慢水合仍可能在某次触发——若未来真撞到 openNewChat 30s 超时，回头把它的 `30000` 提到 `60000` 即可。

### 9.4 claude CP1252 启发式解码
- claude 曾因 CDP charset 误判产生双重编码乱码，`decodeBodyBuffer` 用启发式反向还原（**含 CJK 才采纳还原**）。
- 安全阀门是"含 CJK 才采纳"。⚠️ **下次遇非中文乱码回复（日语假名 / 韩语 / 带重音欧语），应首先想到这里**，而非从头排查——纯非 CJK 场景若触发 charset 误判，会**静默放过一次乱码**（发生概率低，但要知道有这回事）。

---

## 10. 构建 / 重建（给需要改代码的接手者）

- 开发用**托管 node**：`C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2`
- 重建 exe（改了源码之后才需要）：
  ```cmd
  cd /d d:\vscodeworkefile\workbuddy\ai-runtime
  set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
  set NODE_OPTIONS=
  npm run preelectron && npm run pack
  ```
  产物：`release/win-unpacked/AI Runtime.exe`
- ⚠️ `set NODE_OPTIONS=` 必须清掉 WorkBuddy 注入的 safe-delete shim，否则 `copy-gui-assets` 批量拷贝会卡死。
- ⚠️ 见 §1：`preelectron`（重编 `dist/`）+ `pack`（打包已有 `dist/`）必须连跑。
- 小技巧（仅 HTML/CSS 微调）：因 asar 关闭，可直接把新 `dist/gui/index.html` 覆盖进 `release/win-unpacked/resources/app/dist/gui/` 应急，但正经流程还是上面整套命令。

---

## 11. 故障速查（Quick Reference）

| 现象 | 先查 |
|---|---|
| GUI 点啥都没反应 / 底部显示「Core 未连通」 | Core 服务没起或端口断了 → 点「重新检测」；Core 是 GUI 主进程 spawn 的独立 node |
| 调 CLI 返回失败 | 浏览器没点「启动」？Core 没连通？（见 §3 易踩坑） |
| 改了代理不生效 | 没点「重启浏览器」？设置页应有黄字提示 |
| 输出里看到 `[](@replace=N)` / `[(doc_common_card_1)]` / `[(video_note_list_N)]` / `[](@mark_underline=N)` | 占位符 strip 偶发漏？还是进了文档卡片场景 → 见 §7（4 类占位符由代码统一 strip） |
| 非中文回复乱码 | claude CP1252 启发式，见 §9.4 |
| **模型回复乱码 / ◆◆◆◆◆ 钻石问号 / 「无法识别你的消息」** | **Windows curl/CLI 中文编码炸裂！** 终端 GBK 污染了 UTF-8 payload（`agent-integration-guide.md` §3.2 有完整说明与正确姿势）。**中文 prompt 禁止 curl 内联，必须走文件投递 `--data-binary @body.json`**。Python/Node.js 调用不受影响 |
| gemini 总失败 / 显示已过期 | 风控 / 过期，shadow 是有意决定，见 §9.1 |
| 在线状态页某 provider 报「已过期」但 `/run` 实际能调通 | 可能是「已过期」**假阳性**（探测未等水合 / `hasVisibleLoginButton` 误判，见 decisions-log §17）→ 先看 `data/debug/session-watch.log`，必要时重登 |
| 元宝输出混进推理类文本 | 可能进了深度思考，守卫未拦截，见 §9.2 |
| 改了代码 GUI 没变 | 没重建（只改源码不跑 preelectron&&pack 不生效），见 §1/§10 |

---

## 12. 仓库与版本

- 仓库：`lff231118/ai-runtime`
- `master = bd87430`（GitHub 同步，三处一致：本地 HEAD / origin / 远程）
- 决策细节：`docs/decisions-log.md`（§1 provider 格局 / §2 CP1252 / §13 #110 诚实边界 / §14 元宝&千问翻 primary）
- 评估报告：`docs/evidence/`（元宝翻 primary 评估 plan/report/overview）
- 应用形态：Electron + Playwright/Chromium 封装 7 家 provider，可构建（`AI Runtime.exe`）、可分发。
