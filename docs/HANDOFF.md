# AI Runtime v2.0 — 项目收尾与移交总结（Final Wrap-up & Handoff）

> 生成时间：2026-08-30。本文件是 AI Runtime 项目线正式移交翠花前的收尾总结，属转移文档，不在常规运行路径内。代码已收于 GitHub `lff231118/ai-runtime`（master），日常运行以 `README.md` / `docs/USER_MANUAL.md` / `docs/decisions-log.md` 为准；本文件只做「项目线收口 + 已知留白 + 清理清单 + 记忆现状」的汇总。

---

## 0. 仓库与版本状态

- **撰写时 master SHA：`f39ef5c`**（2026-08-30，含 README 补 qianwen/yuanbao 两家 provider + `.gitignore` 忽略 `.workbuddy/`），已 push GitHub，与远端一致。
- **后续变更（截至本更新）**：已推进至 `bd87430`（2026-08-31），含 qianwen/yuanbao「已过期」假阳性修复（decisions-log §17）、维护定案报告入库（§15）、配置值 grep 纪律（§6）。**本文件为移交快照**，结论以 2026-08-30 当时为准，**不随后续代码改写**；最新格局以 `docs/decisions-log.md` §1 / §15–§17 为准。
- 所有 review 分支已清理，本地 + 远程无残留。
- 工作树干净：仅 `.workbuddy/`（项目记忆/缓存目录，已 gitignore）未跟踪。

---

## 1. 最终 Provider 格局（6 primary + 1 shadow）

代码实际 **7 家 provider**，`captureMode` 分布如下（以 `src/providers/*.ts` 的 `CONFIG` 为准；不设则回落全局默认 `shadow`）：

| Provider | 模式 | 翻 primary 时间 / 验证证据出处 |
|---|---|---|
| **qwen** | `primary` | Phase 1 起即 primary（早期） |
| **deepseek** | `primary` | Phase 1 起即 primary（早期） |
| **chatgpt** | `primary` | P5 Step 4 翻 primary（chatgpt 翻 primary 那轮确立） |
| **claude** | `primary` | 2026-08-05 翻 primary；前置 CP1252 双重编码修复 `decodeBodyBuffer`（`src/network/encoding.ts`，decisions-log §2），4 个新提示词 primary 复测 `netText` 全净、零 `â€` 类 mojibake |
| **qianwen** | `primary` | 2026-08-29 经一日三变（`cc8cca6` 翻 → `923d4fe` 撤回 → `9e3a1bc` 重翻）确认；6 样本双轨（`data/step3-dual-track.json`），纯文字零丢失（差异均为 markdown 水平线 / 文档卡片 artifact），详见 decisions-log §14.1 |
| **yuanbao** | `primary` | 2026-08-29 翻 primary（commit `4c9afe3` → 合 master `a6f87b4`）；7 样本双轨（2 短 + 2 中 + 2 长 + 1 超长 1500 字），`@replace` strip 7/7 零残留、纯文字逐字符相等，报告 `docs/evidence/yuanbao-primary-eval-report.md`，详见 decisions-log §14.2 |
| **gemini** | **`shadow`**（明确跳过） | 2026-08-05 决策维持 shadow；理由：Google 网络风控不确定性，曾撞 429 / `ERR_CONNECTION_CLOSED`，属出口 IP 信誉问题非代码缺陷，不阻塞项目进程，待风控稳定再评估（decisions-log §1） |

> 注：本格局为 **6 primary + 1 shadow**。移交时以 `docs/decisions-log.md` §1 表格为准（该表随每次翻 primary 更新并锚定日期 / commit）。「qwen ≠ qianwen」是两个独立 provider 文件，合计 7 家，不是 6 家。

---

## 2. 两条已知留白（原样保留，不得省略）

### 2.1 元宝「深度思考」守卫未验证（decisions-log §14）

- `yuanbaoContentExtractor`（`src/network/protocols.ts:309`）用 `type==='text'` 守卫排除思考 / 检索帧，但该守卫对「深度思考模式下的实际帧结构是否仍为 `type:'reasoning'`（正确排除）还是也用 `type:'text'` 仅内容不同（守卫失效、思考内容污染正文）」——**未经验证**。
- 真机数据仅覆盖默认路径（快速回答）：sim 93.4%，差异根因 = `[](@replace=0)` 引用占位符 artifact + CRLF/LF 行尾；去占位符 + 归一换行后 net/sel 逐字符相等、4gram=100% → 默认路径内容完整、无丢失。
- **关键前提（截图铁证）**：元宝「深度思考」是输入框上方手动下拉选项（模型 → 快速回答 / 深度思考 / 专家模式），**默认选中「快速回答」**；Runtime 的 `/run` 调用路径（adapter 里无任何切换模型的动作）在默认情况下**不会进入深度思考模式**，除非用户上次手动切过且状态被浏览器持久化记住。
- **决策 = 有意识收窄验收范围（非「验证通过」）**：默认路径（快速回答）✅ 已用真机数据验证内容完整、artifact 归因清楚；深度思考场景 ❌ **未验证**，明确排除出本次验收范围。理由：(a) 该模式需用户手动下拉切换，Runtime 当前不具备自动触发能力；(b) 默认调用路径不会进入此模式。
- **已知局限（留痕，与 §2 claude CP1252 / §4 chatgpt 白名单同类处理）**：
  - `yuanbaoContentExtractor` 的 `type==='text'` 守卫对深度思考帧是否有效，仍是**未验证假设**。
  - 若未来 (a) Runtime 增加了预设对话模式的能力（如自动选「深度思考」），或 (b) 元宝把默认策略从「快速回答」改成「深度思考」，**必须重新跑此项验证**，不能默认「当初测过」。
  - 排障时若发现 yuanbao 输出含异常推理 / 思考类文本片段，应首先想到「可能进入了深度思考模式、type 守卫未拦截」，而不是从头排查协议端点。
- **与 §3.1「4012=截断」教训的对偶**：那次是「没验证却当成结论」；本次要避免的是「决定不验证被后人误读成验证过了」。本条留痕确保后人一看就知道「这个坑当初是有意跳过的、不是漏测的」。

### 2.2 gemini 维持 shadow 的原因（decisions-log §1）

- Google 网络风控不确定性：历史撞过 429 / `ERR_CONNECTION_CLOSED`，属出口 IP 信誉问题、非代码缺陷。
- 为其卡住整个项目进程不划算 → 维持 shadow，待风控稳定再评估翻 primary。
- 关联影响：gemini `sessionValid=false` 可能由**三种读法并列**（非两种）——(a) 真过期 / 未登录（与 shadow provider 网络风控、最旧 session 一致，更可能）；(b) 慢水合 + `checkSessionValid` 在 5s 时误读为未登录；(c) **沙箱出口 IP 本身触发了 gemini 风控**。当前数据无法 100% 排除 (b)/(c)；若要彻底排除 gemini 歧义，需带显示器真机 + re-login gemini 复测（非代码缺陷，属独立维护项）。详见 decisions-log §13 诚实边界三项。

---

## 3. 草稿清理清单（指令②）

- **保留并纳入版本控制（`docs/evidence/`，与 decisions-log 引用对得上）**：
  - `docs/evidence/overview.md`
  - `docs/evidence/yuanbao-primary-eval-overview.md`
  - `docs/evidence/yuanbao-primary-eval-plan.md`
  - `docs/evidence/yuanbao-primary-eval-report.md`（被 decisions-log §14.2 引用）
- **已删除（一次性调试脚本 / 补丁 / 试验代码，不保留在工作树）**：
  - 原 15 个未跟踪草稿按计划分类：有留档价值的评估报告（如上）归档进 `docs/evidence/`；其余一次性调试脚本、补丁、试验代码已删。
  - 当前工作树已**无任何未跟踪草稿**（`git status` 无 `??` 项）。
  - 另：根目录遗留的被 `*.log` 忽略的本地调试日志（dbg-gemini.log / git-status.log / pack-debug.log / probe-tmp.log / push.log / serve_smoke.log / step2-check.log）已清理，保持工作树整洁。
- **未动（有意保留的回归工具，非草稿）**：`src/debug/` 下 30 个已跟踪 `.ts` 验证 harness（analyze-/capture-/verify- 系列）属回归测试工具，已纳入版本控制，不在清理范围。

---

## 4. 其他已知边界（建议翠花关注，非阻塞）

- **`openNewChat` 裸 30s 超时残留**（decisions-log §13）：`BaseWebChatAdapter.ts:111` 的 `openNewChat` `waitForSelector(sel, { timeout: 30000 })` 自初始 commit `afa3565`（08-03）起未被任何修复覆盖。headed 真机复测（2026-08-29 harness `verify-110-session-expired.ts`）有效 session（claude 6953ms / chatgpt 11685ms）未触发；gemini 触发但 `sessionValid=false` → 归因真过期侧 → 裁定「已知理论风险、同构于 #110 但未实锤、暂不处理（裁定②不执行）」。若未来某 provider 在**有效 session** 上撞到此 30s，需将其提至 60s。
- **claude CP1252 修复为启发式**（decisions-log §2）：`decodeBodyBuffer` 是「B 类模式匹配式反向还原」，安全阀门 =「含 CJK 才采纳还原」。纯非中文场景（日语假名 / 韩语 / 带重音欧语）若触发 CDP charset 误判，会静默放过一次乱码；下次遇非中文乱码回复，应首先想到此处，而非从头排查。
- **日志时间戳为 UTC（带 Z）**：分析 `gui-events.log` / `core-stdio.log` 先 +8h 换算北京时间再与截图对线（decisions-log §12），否则会制造「时间对不上」的假矛盾。
- **`AIRUNTIME_HARD_CAP_MS` 测试开关红线**（decisions-log §11）：生产绝不设该 env、不在 `data/settings.json` 留 `hardCapMs`；打包脚本 `scripts/pack-restore-data.js` 强制剥离，防止低阈值经 settings.json 通道潜入生产、把长文 provider 过早截断（qwen ~67s 才完成的案例量化：18s 仅捕获 131 字 vs 120s 完整 2027 字）。

---

## 5. MEMORY.md 现状

- 项目级 `D:\vscodeworkefile\workbuddy\.workbuddy\memory\MEMORY.md` 已精简重写（此前 110 行超限被截断），保留：运行 / 验证前提、沙箱 git 怪异与底层绕过（`write-tree`+`commit-tree`+写 loose ref、push 按 SHA）、构建链 `preelectron && pack` 必须连跑、Provider 7 家格局、review-first 与推送审查与文档-代码一致性等跨项目纪律，并补 2026-08-30 git 教训、标注过时项。
- **该文件不在 git 内**（位于 `.workbuddy/`，已 gitignore），故不随仓库分发；如后续有实质更新，需单独核对，不在本仓库 review 流程内。
- 用户级 `~/.workbuddy/MEMORY.md` 同步记录了 review-first / 推送前严谨审查 / 文档与代码状态一致性等跨项目约定。

---

## 6. 移交结论

AI Runtime 项目线（P(-1) ~ P7b 全收口；7 家 provider 格局稳定，6 primary + 1 shadow；GUI 暗紫重设计落地；使用手册 `docs/USER_MANUAL.md` 已入库；本收尾总结 `docs/HANDOFF.md` 入库）自本总结起正式移交翠花。Silver 侧无需要主动跟进的开放项。

后续若有新 provider 接入 / 已知留白重新验证 / 依赖升级，按 `docs/decisions-log.md` 纪律「改动范围 = 验证范围 = 文档范围」同步推进即可。
