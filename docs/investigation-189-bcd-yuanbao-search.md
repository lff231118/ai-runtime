# #189-B/C/D 调查：元宝「联网搜索 ~10 分钟 + 生成两个文件」

> 调查时间：2026-09-04（代码层探查）→ 2026-09-07（真机抓包实证）
> 方法：先纯读码定位可疑点，再 Silver 本机 headed 跑 `capture-yuanbao-search.ts` 取实证。
> **关键反转（2026-09-07）**：真机抓包**直接证伪**了原最强假设（180s 硬截断→客户端重试堆叠≈10min），并排除了 #189-D 双流 / 下载成因。单 run 实际健康（73.3s、单流、[DONE]、0 下载）。
> **最终结论（2026-09-07 用户澄清）**：「10 分钟」= 元宝对复杂联网搜索任务的**正常端到端耗时**（73.3s SSE 完成 + 后续思考整理/长文渲染/生成附件）；「两个文件」= 元宝**产品功能**（回复末尾自动生成 `.md` 报告 + `.csv` 数据附件），非 bug 非下载。**#189-B/C/D 可全部正式关闭，无需代码修复。** 唯一残留设计为「文件内容捕获边界」（§9），属已知能力边界，非本次 bug。

---

## 0. 真机实证结论（2026-09-07，决定性的那一份证据）

Silver 本机 headed 跑 `src/debug/capture-yuanbao-search.ts`，prompt=「请联网搜索：2025年最新发布的AI训练芯片有哪些？」。落盘 `data/debug/yuanbao-search-raw.txt` + `yuanbao-search-parsed.txt`。

| 实测项 | 结果 | 含义 |
|---|---|---|
| 单 run 真实流式耗时 | **73.3s**（首个且末个 `/api/chat` 响应均 @ T+73.3s） | **远低于 180s 硬上限，无截断** |
| `/api/chat` 流数 | **1**（pathname `/api/chat/0QEg8ws898C`） | **非双流**（#189-D 双 SSE 流假设排除） |
| `[DONE]` endMarker | **1/1 命中** | 正常收尾，非静默窗/硬上限兜底 |
| 流响应字节 | **255760 bytes** | 完整长文，非垃圾 |
| 前端下载事件 | **0** | 「两个文件」**非前端下载**（下载成因排除） |
| DOM 中间态 | T+10.4s→T+55.5s 稳定 30 字「我来联网搜索 2025 年发布的 AI 训练芯片最新信息。」 | #189-C 中间态**真实存在**（30 字 < #189-A 的 50 下限，已被门禁拒） |

**⇒ 单 run 在浏览器侧完全健康**：ai-runtime 走 `YUANBAO_PROTOCOL` 监听该单条 255KB SSE 流，@[DONE] 即收尾，耗时 73.3s ≪ 180s，无截断、无双流、无下载。

**⇒ 原 §3 假设（180s 硬截断→重试堆叠≈10min）被证伪**：单 run 根本没到 180s，不会触发 `truncated`、不会引发 ai-runtime 内部重试（代码层也已确认答案等待路径零重试循环）。

**⇒ 「10 分钟 + 两个文件」不在 ai-runtime 单次 run 内发生**，必有外部成因（见 §8 待澄清项）。

---

## 1. 已确认的时间窗（代码层，仍有效作为背景）

| 常量 | 取值 | 位置 | 说明 |
|---|---|---|---|
| `RESPONSE_HARD_CAP_MS` | **180000 (180s)** | `hardCap.ts:18` 默认 `DEFAULT_HARD_CAP_MS=180_000`；`ResponseListener.ts:74` | 网络监听整体硬上限 |
| `WAIT_RESPONSE_HARD_CAP_MS` | **180000 (180s)** | `BaseWebChatAdapter.ts:34` = `resolveHardCapMs()` | 同解析点，默认 180s |
| `SILENT_WINDOW_MS` | 5000 (5s) | `ResponseListener.ts:62` | 末批后无新响应 5s 收尾 |
| `SIGNAL_C_PROBE_MS` | 10000 (10s) | `BaseWebChatAdapter.ts:13` | 信号 C 早期降级探测窗 |
| `containerGateMs` | min(timeout, 60000)=60s | `BaseWebChatAdapter.ts:863` | DOM 容器门禁上限 |
| `waitForResponse` 默认 timeout | 180_000 (180s) | `BaseWebChatAdapter.ts:837` | `opts.timeoutMs ?? 180_000` |

解析优先级（`hardCap.ts:6`）：`env AIRUNTIME_HARD_CAP_MS` > `settings.json hardCapMs` > 默认 180000。

---

## 2. 单 run 上限推导（代码层，仍成立）

网络监听收尾三选一：① `endMarker` `[DONE]` 立即收尾；② 静默窗 5s；③ **硬上限 180s 截断兜底** `resolveAccumulated(false)`。

`waitForResponse` 的 netPromise 等待 `remaining = max(0, min(timeout, 180s) - elapsed)`。单次 `/run` 网络等待 ≤ 180s，硬上限保证绝不超。

重试/循环：全仓 grep —— 唯一重试在 `gotoWithRetry`（导航 3 次）与 `BrowserManager` 启动 3 次。**答案等待路径零重试循环**。

**⇒ 代码层结论未变：ai-runtime 单次 run 不可能自发生成 10 分钟。** 这与 §0 真机实证一致。

---

## 3. 原根因假设 —— **已证伪（2026-09-07 真机实证）**

原假设：元宝联网搜索服务端耗时 >180s → 180s 硬截断 → `truncated:true` → 客户端重试 → 3×180s≈10min。

**反证**：真机单 run = 73.3s、[DONE] 正常、255KB 完整、无截断。**该假设不成立。** 保留此处仅为记录调查轨迹，不指导修复。

---

## 4. 三故障面重新判定（基于实证）

### #189-C：假完成态（30 字 DOM 中间态）—— 真实存在，已被 #189-A 覆盖
- 真机实测 T+10.4s→T+55.5s 稳定显示 30 字「我来联网搜索…」，正好落在检索阶段（首帧 SSE @ T+73.3s）。
- ai-runtime 捕获源是 **SSE 流（255KB）而非此 DOM 中间态**，故该 30 字通常**不会**进入 `netText`；即便进入，`MIN_NET_TEXT_LEN=50` 也直接拒（30<50），回退 DOM 权威源。
- **结论：#189-C 在当前代码下基本无害，实证已确认门禁覆盖。无需额外修复。**

### #189-D：双 SSE 流 / 「两个文件」—— 双流假设排除，下载成因排除
- 真机实测 **单流**（1 个 `/api/chat` pathname），无双流。
- 前端下载事件 **0**，「两个文件」不是下载。
- 代码侧 `fs.write` 候选（session-watch.log / model-pin.log）为调试日志，**非每次 run 必产**。
- **结论：#189-D 双流假设不成立。** 「两个文件」剩两种可能：① 元宝 UI 把回答渲染成两块（检索引用卡 + 正文），被 `extractResponse`/`turndown` 一并抓出——属正常 UI 表现非 bug；② 客户端多次 run 产生的多份调试输出。**须 Silver 澄清「两个文件」具体所指（见 §8）。**

### #189-B：`SIGNAL_C_PROBE_MS=10s` —— 实证下影响更小
- 单 run 首帧 @ T+73.3s，监听本身等满 73s 拿到 [DONE]；10s 探测窗只影响 `waitForResponse` 早退路径选择（早降级走 DOM），**不导致截断**（硬上限 180s 兜底）。
- 真机单 run 成功，说明即便早降级，最终仍经 180s 网络兜底拿全。
- **结论：#189-B 在实证下非主因，可降级为「后续体验优化」（元宝联网搜索把 SIGNAL_C_PROBE_MS 提到 30-60s 减少 DOM 早降级），不阻塞交付。**

---

## 5. 已修：120s/180s 注释漂移（B）
`BaseWebChatAdapter.ts` / `base.ts` / `ResponseListener.ts` / `yuanbao.ts` 共 13 处注释写死 120s/120000，实际默认 180_000。已纯注释修正（含 `SHADOW_NET_TIMEOUT_MS` 处 120s→15s 真漂移），提交 `0242909` 推送 + ls-remote 核验通过。**与 §0 实证一致：真实上限是 180s，单 run 73.3s 安全。**

---

## 6. 实证 harness（A，已交付，debug 不入库）
`src/debug/capture-yuanbao-search.ts`：headless 结构、需 storageState + 显示器，挂 `page.on('response')` 抓 `yuanbao.tencent.com` 所有 POST + `page.on('download')` + DOM 周期采样，落 `data/debug/yuanbao-search-raw.txt` + `yuanbao-search-parsed.txt`。tsc 零错。本次实证即由它产出。

---

## 7. 下一步（A 已完成，B/C/D 收口）
- **#189-A**：已推送 `4b23952`，post-commit #177 headed 回归仍待 Silver 本机跑（普通问答 `source=network` + 搜索模式不再出「网页搜索完成」垃圾）。本次实证单独看元宝联网搜索浏览器侧健康。
- **#189-B/C/D**：代码层 + 真机实证 + 用户澄清**全部收口，非 ai-runtime 缺陷**，无需代码修复（详见 §8 澄清 + §9 边界）。

---

## 8. 用户澄清（2026-09-07，决定 10min/2file 真因）
1. **「10 分钟」= 元宝对复杂任务的正常端到端耗时**，非单次 run 问题。构成：联网搜索（检索阶段，SSE 首帧 @T+73.3s）+ 思考整理 + 长文回复渲染 + 生成附件文件。ai-runtime 在 73.3s 已 `[DONE]` 收尾拿到 255KB，后续渲染/文件生成是元宝前端行为。
2. **「两个文件」= 元宝产品功能**：回复末尾自动生成 `AI编程助手工具对比报告.md`（完整结构化报告，数千字）+ `ai_coding_pricing_data.csv`（17×7 价格数据）。是元宝的「联网搜索→分析→生成报告+数据附件」能力输出，非 bug、非前端下载（`page.on('download')` 实测 0 事件，属 UI 内部文件组件）。
3. **无需单跑 `/run` 验证**：Silver 判定「没必要单跑一次问题，也不合理」。改为代码实证（§9）直接回答「ai-runtime 实际交付了什么」，结论见 §9。

---

## 9. 文件捕获边界（代码实证，非 bug，属设计能力边界）
**用户追问直答：是的——元宝回复里生成的 `.md`/`.csv` 附件，ai-runtime 的 `/run` 返回 `text` 看不到/拿不到其完整内容。**

代码实证（`src/extractor/ResponseExtractor.ts` + `yuanbao.ts:48-50`）：
- 元宝捕获仅两条路径：① 主路径 `[aria-label="复制"]` 点复制按钮读剪贴板（元宝复制按钮只复制**对话气泡正文**，不含独立附件卡片）；② fallback 取 `.hyc-content-md.hyc-content-md-done` 容器 `.innerHTML()` → turndown 转 markdown（该容器是 **AI 回复 markdown 正文块**，文件卡片在其**外**作为独立附件元素）。
- 全仓 grep `attachment`/`.csv`/`.md`/下载卡片处理 → **零**相关逻辑。ai-runtime 无任何文件附件解析/下载能力。
- **⇒ `/run` 返回的 `text` = 对话气泡里的 markdown 文本（含报告摘要级内容），不含 `.md`/`.csv` 附件完整内容。**

**影响评估（依用户截图）**：
- 对话气泡文本已含**核心信息**（价格表、人群选型、五层工作流、合规建议、"三个坑"）——调用方（翠花）拿摘要足够。
- 完整 `.md`（数千字详版）/`.csv`（原始数据）在气泡**外**的附件里 → ai-runtime 当前**交付不到**。
- 若调用方必须取附件原文件 → 需增强（见下）。

**是否要修（产品决策，不在 #189 范围）**：
- 接受现状：文本回复含摘要，不改；
- 或增强：识别元宝文件卡片、提取文件名/链接、下载内容内联或作为 `attachments:[{filename,content}]` 随 `/run` 返回。建议**单开新任务**（如 #192）评估，不与 #189 混淆。

> 注：#189 系列（A 门禁 + B/C/D）本质是「联网搜索 P1 假阳性 + 耗时误解」。本次澄清后，B/C/D 全部关闭，A 的 post-commit #177 回归独立进行。文件捕获边界是新课题，独立跟踪。
