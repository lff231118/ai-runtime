# Group A 四家测试矩阵（重排版，2026-08-28）

> 配套 `docs/decisions-log.md` §11。本矩阵取代早期"低阈值 → `truncated:true`"的朴素预期，按 Claude 终核准口径重排：**栏 A（useSignalC 生效）与栏 B（`waitMatched`/netHit 命中）分开观测，`netHit`/`matched` 作为独立列，claude/deepseek 低阈值组不再无条件断言 `truncated:true`。**

## 1. 前置

- **构建**：双击 `release/win-unpacked/AI Runtime.exe`（已含全套 `[diag:*]` 诊断）。agent 无法自启 GUI，须 Silver/翠花在带显示器机器上 headed 跑。
- **低阈值组（18s）**：打包产物 `data/settings.json` 须含 `"hardCapMs": 18000`（当前已手写进产物）；对照组前**先删此行**或重建默认（120000）。
- **⚠️ 不同 prompt 规则（Silver 硬性）**：每次真机验证必须用**不同的、从未用过的**提示词，5 个 provider 绝不复用同一句；prompt 长度取中等（期望回答 ~200 字）。
- **观测来源**：exe 控制台 + `core-stdio.log` 的 `[diag:*]` / `[diagnose]*` / `[run]` 行。

## 2. 栏 A 不变量（所有 primary provider，低阈值 + 对照组都必须成立）

这是 `ExecutionEngine.ts:27` `useSignalC:true` 修复的"共享机制级"断言，**与具体 provider、与阈值无关**：

| 观测项 | 期望 | 来源行 |
|---|---|---|
| `netActive` | `true` | `[diag:waitForResponse] start netActive=...` |
| `useSignalC` | `true` | 同上 `useSignalC=...` |
| `listener` | `true` | 同上 `listener=...` |

栏 A 任何一项为 `false` → 判定修复回退，整组无效，先查 `ExecutionEngine.ts` / `beginNetworkCapture`。

## 3. 低阈值组（18s）期望与合法结果

`truncated` 的最终值**只取决于 `netHit` 与 18s 内是否完成**，与栏 A 是否生效无因果。按 `captureAnswer` 实际分支，低阈值下有三种合法结果：

| 结果 | 触发条件 | netHit | truncated | ok | 类比实测 |
|---|---|---|---|---|---|
| **L1** 网络窗口内正常收尾 | `netHit=true` 且 `resolveAccumulated` 由 `endMarker` 在 18s 内触发 | true | `false` | true | deepseek（14.8s 命中、14.97s 完成）|
| **L2** DOM 兜底（网络晚到）| `netHit=false`（10s 探测超时 + 18s 内未匹配）→ `captureAnswer` 走 network-fallback(DOM) | false | `false`（恒 false）| true | claude（35.7s 才匹配，靠 DOM 出结果）|
| **L3** 真截断（设计目标）| `netHit=true` 且 `resolveAccumulated` 由 `hardTimer` 在 18s 触发（网络匹配但未完成）| true | **`true`** | true | 需"早匹配但 >18s 才完成"的响应才出现 |

**断言规则（关键）**：
- 栏 A 三项必为 `true`（见 §2）。
- L1 / L2 / L3 **任一出现均合法**，不得因出现 L2（truncated:false）就判失败。
- **仅当 `netHit=true` 且 `resolveAccumulated` 触发方为 `hardTimer` 时，才断言 `truncated:true`（即 L3）**；其余情况 `truncated:false` 是正确预期。
- L3 在自然时序下偏少见（claude 网络常 >18s 才到 → 多落 L2；deepseek 多在 18s 内完成 → 多落 L1）。若要稳定复现 L3，需选"网络早匹配（<18s）但整响应 >18s 才完成"的 prompt/provider 组合；若自然运行未命中 L3，截断**透传路径**的正确性由下方单元 harness **实证兜底**，不阻断本组通过：

  **L3 单元 harness（`src/debug/verify-truncation-l3.ts`，纯 node、不依赖浏览器）**：用 mock Playwright context/response 驱动 `ResponseListener`，人为构造"netHit=true（matchedCount>0、text 非空）但 `hardTimer` 先于 endMarker/静默窗触发 → `complete=false`"，断言 primary 分支（镜像 `BaseWebChatAdapter.ts:571` 的 `net.result?.complete === false`）`truncated=true`。两个进程分别固定硬上限：
  ```bash
  tsx src/debug/verify-truncation-l3.ts l3   # 硬上限 500ms < 5s 静默窗 → hardTimer 先触发 → complete=false → truncated=true
  tsx src/debug/verify-truncation-l3.ts l1   # 硬上限 120000ms 且发 endMarker → complete=true → truncated=false（对照）
  ```
  已运行验证：l3 输出 `by=hardTimer complete=false matched=1 textLen=11 netHit=true truncated=true`、l1 输出 `by=endMarker complete=true truncated=false`，两者均 PASS（exit 0）。
  `captureAnswer` 三分支（shadow 恒 false @557 / primary @571 / network-fallback 恒 false @585）是同一 `complete` 值的单行三元，由代码审查覆盖；harness 验证的是真正不确定、且浏览器无关的 `ResponseListener` 硬上限截断机制本身。

## 4. 对照组（120s 默认）

`hardCapMs` 删除或重建默认。期望**所有 provider 完整响应、`truncated:false`**：

| Provider | 期望 |
|---|---|
| claude / deepseek / chatgpt（primary）| `truncated:false`，`ok:true`，完整 markdown（无人工截断）|
| gemini（shadow）| `truncated:false`（**恒 false**，shadow 分支写死），`ok:true`（非 429 时）|
| qwen（primary）| `truncated:false`，`ok:true`（协议漂移判定 08-28 已推翻，见 decisions-log §3.3）|

对照组意义：证明默认 120s 下不产生任何 `truncated:true`，与低阈值组形成对照，确认阈值开关本身不引入内容缺失。

## 5. 逐 provider 矩阵

| Provider | 模式 | 栏 A（必过）| 低阈值(18s) 合法结果 | 低阈值 truncated 断言 | 对照(120s) |
|---|---|---|---|---|---|
| claude | primary | netActive/useSignalC/listener 全 true | L1 / L2 / L3（实测多 L2）| 仅 `netHit=true & hardTimer` → `true`，否则 `false` | `truncated:false`, ok:true |
| deepseek | primary | 同上 | L1 / L2 / L3（实测多 L1）| 同上 | 同上 |
| chatgpt | primary | 同上 | L1 / L2 / L3 | 同上 | 同上 |
| gemini | shadow | 同上（信号 C 仍挂，但 captureAnswer 走 shadow）| `truncated:false`（恒 false），ok:true | **恒 false，不得预期 true** | `truncated:false`, ok:true |
| qwen | primary | 同上 | L1 / L2 / L3（同其余 primary）| 仅 `netHit=true & hardTimer` → `true`，否则 `false` | `truncated:false`, ok:true |

## 6. 观测列定义（每次 `/run` 必记）

| 列 | 取值 | 来源 |
|---|---|---|
| netActive / useSignalC / listener | true/false | `[diag:waitForResponse] start ...` |
| waitMatched | `命中 @<ms` / `超时未命中 @10000ms` | `[diag:waitMatched]` |
| matchedCount | 整数 | `[diag:waitMatched] matchedCount=N` / `[diag:resolveAccumulated]` |
| netHit | true/false | `[diag:waitForResponse] race结果 first=... netHit=...` |
| resolve trigger | `hardTimer` / `endMarker` / `dom` | `[diag:resolveAccumulated] 触发 by=...` |
| truncated | true/false | `[run] provider=... truncated=...` |
| ok | true/false | `[run] provider=... ok=...` |
| elapsed / md_len | ms / 字符数 | `[run] ... elapsed=...`（md_len 见响应体或日志）|

## 7. 通过标准（汇总）

- **栏 A**：4 家 primary（claude/deepseek/chatgpt/qwen）+ gemini 的 `netActive/useSignalC/listener` 全 `true` → 共享机制级修复确认。
- **低阈值组**：每家出现 L1/L2/L3 之一即合法；若某次出现 L3（`netHit=true & hardTimer`），其 `truncated:true` 必须正确透传（HTTP 响应 + `[run]` 日志 + 日志记入）。L3 的截断透传代码路径已由 `src/debug/verify-truncation-l3.ts` 单元 harness 实证（见 §3）。
- **对照组**：4 家非 qwen 均 `truncated:false`、完整响应；gemini 恒 false。
- **qwen**：协议漂移判定已于 08-28 被 120s 对照组推翻（decisions-log §3.3），回归与各 primary 一致的栏 A + 低阈值/对照；原协议侦察任务撤销，不阻塞其余 4 家。

## 8. 附：与 decisions-log §11 的关联

- L2（`network-fallback` 恒 `truncated:false`）正是"hardCapMs 意外留在生产时，DOM-网络时间差竞速被掩盖"的机制根源（见 §11 末条）。
- 情况 A（DOM-网络时间差良性）已判定成立，本矩阵 L2 为预期合法结果，非缺陷。

## 9. qwen 协议侦察 runbook（**已撤销，2026-08-28**）

> ⚠️ **本节作废**：qwen 协议漂移判定已被 08-28 的 120s 对照组实测推翻（同一 qwen 在 120s 下 `matchedCount=0→1`、66.6s 匹配、`netText=2027` 完整收尾）。**原 green-light 的协议侦察任务撤销，无需执行。** 详见 `docs/decisions-log.md` §3.3。qwen 的栏 A + 低阈值/对照观测与其他 primary provider 一致，见 §4 / §5 / §7。以下为历史遗留内容，仅供追溯，不再执行：

qwen 协议漂移（host/pathname/选择器全过期）已实锤，按 P-1 指南 + `probe-protocol.ts` 流程重新侦察。**此步必须在 Silver 带显示器的机器上 headed 跑**（agent sandbox 无显示器、且可能触发 SSO/验证码），下面给出命令与产出规范，Silver/翠花执行。

**9.1 网络层侦察（端点 / 协议类型 / 结束标记 / chunkMode）**
```bash
# 复用已存会话 data/sessions/qwen.json（Silver 已重登，应有效）；headless 跑即可抓流量
tsx src/debug/probe-protocol.ts --provider qwen
# 若会话失效需重登：先在 GUI 手动登录 qwen，再跑上一条
```
- 产出：`data/protocol-probe/qwen-all-candidates.json`（所有候选响应）+ `qwen-answer-raw-N.txt`（真实回答流）。
- 重点确认：① 传输类型是否还是 http-sse，还是换成了 websocket（怀疑已久）；② 真实 API 端点的 host + pathname；③ 结束标记字符串；④ chunkMode（delta/cumulative）。

**9.2 DOM 选择器重采**（`.qwen-chat-message-assistant .custom-qwen-markdown` 已过期）
- 套用 `docs/P-1-verification-guide.md` §三「自动扫描 + 确认」流程，更新 `src/providers/qwen.ts` 的 `responseContainerSelector`。

**9.3 产出更新（按 Step 0 格式，文档须跟上）**
- 更新 `src/network/protocols.ts` 的 `QWEN_PROTOCOL`（host / pathnamePattern / endMarker / type / chunkMode）。
- 更新 `docs/verification-results.json` 的 qwen 条目（协议类型 / 端点 / 结束标记 / chunkMode / 首块差异）。
- 若确认换成 websocket：这是 Step 0 级别的协议重接线（非改个 pathname 正则），按同等严谨度对待，不在本矩阵范围内走简化。

**9.4 侦察完成后**：qwen 单补测，套用本矩阵 §5 的 qwen 行（栏 A 不变量 + 低阈值/对照），不阻塞其余 4 家。
