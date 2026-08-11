# P5 Step 5 — 设置面板（/api/settings PUT 落地 + 配置项暴露）

> 预备计划文档：先在代码实证基础上钉死「哪些配置项、怎么读、改了何时生效」，再落地。
> 实证来源（`git log` + `grep`/`Read`，非文档推断）：HEAD=`59fa959`，分支 `master`。
> 关联：decisions-log §5（契约草案含 `/api/settings` GET/PUT）、§8（端口固定 8787）、§1（captureMode 现状）；P4 计划 commit `59fa959`。
> 本文件是**预备**，不写实现代码；方案经 review 后再动手。

---

## 1. 目标

落实 decisions-log §5 契约里已约定但 501 的 `PUT /api/settings`，并补上 GUI 设置面板。暴露真实配置项、让用户在 GUI 改设置，且**清楚区分「改了立刻生效」与「改了要重启浏览器/服务才生效」**——避免 Step 3 那类「方案看着没问题、真机才撞 launch-time 坑」的返工。

范围严守 §8.1 边界：**薄包装 + GUI 面板，不重构 Core 内核逻辑**（login/run/watch 不动）。

---

## 2. 实证现状（代码行号，非文档推断）

- **`/api/settings` 现状**（`src/server/RuntimeHttpServer.ts:132-140`）：
  - GET 返回 `{ proxy: resolveProxy() ?? null, note: 'PUT 热更新将在后续 PR 实现' }`。
  - PUT 直接 `501`。
- **proxy 解析**（`src/browser/BrowserManager.ts:38-52`）：`resolveProxy()` 读 `AIRUNTIME_PROXY` > `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`（含小写）→ 补 `http://` 前缀。无持久化层。
- **proxy 应用时机 = launch-time（关键坑）**：`BrowserManager.launch()`（`BrowserManager.ts:58-73`）在 `chromium.launch({ proxy: { server, bypass } })` 时把 proxy 钉死，**launch 后不可变**。
- **core 生命周期**：`RuntimeCore.start(opts?)`（`:28-31`）`this.opts = {...this.opts, ...opts}` 后 `browser.launch(this.opts)`；`stop()`（`:339-343`）`browser.close()`。**没有「改 proxy 后热重启」单方法**——proxy 生效必须 `stop → 改 this.opts → start` 串联。
- **captureMode 解析时机 = 提取时实时（与 proxy 相反，可热更新）**：`BaseWebChatAdapter.resolveCaptureMode()`（`:360-365`）在 `beginNetworkCapture()`（`:381`）和 `captureAnswer()`（`:427`）**每次提取都调用**，读 `this.config.captureMode` > env `NETWORK_CAPTURE`（默认 shadow）。
- **captureMode 当前来源**：各 provider 硬编码 `config.captureMode`（`src/providers/*.ts` CONFIG）——deepseek/qwen/chatgpt/claude = `'primary'`；gemini **不设** → 回落全局 shadow（decisions-log §1：Google 风控不确定性，暂缓不阻塞）。
- **debug 读取时机 = 每条日志调用时**：`BaseWebChatAdapter.ts:58`、`ResponseExtractor.ts:26` 读 `process.env.AIRUNTIME_DEBUG === '1'`。若改走 settings 对象即可热生效。
- **httpPort = 启动定死 8787**：`cli/index.ts` + `RuntimeHttpServer.DEFAULT_PORT`；decision §8 明确固定、不随机、GUI 不应改（只读或隐藏）。
- **offscreen/stealth/headless = launch opts**：`control/start` 固定 `headless:false`（`RuntimeHttpServer.ts:94`）；属运行模式，**非用户设置项**（可在面板只读展示，不开放编辑）。
- **无 settings 持久化层**：`grep` `settings.json|loadSettings|saveSettings|configStore` → **零命中**。Step 5 必须新建（如 `data/settings.json` + loader/saver）。
- **GUI 现状**：renderer 已有三态 + 登录/重登/保存按钮（Step 2/4），**无设置面板**。

---

## 3. 候选配置项清单 + 读取机制 + 热更新分类

| 配置项 | 当前来源 | 当前读取时机 | 热更新？ | 改动生效方式 |
|---|---|---|---|---|
| `proxy` | env `AIRUNTIME_PROXY`（`BrowserManager:42`） | launch（`BrowserManager:59-73`） | ❌ 否 | 需 `stop → 改 opts → start` 重启 browser |
| `proxyBypass` | 默认 `localhost,127.0.0.1,*.local`（`BrowserManager:35`） | launch | ❌ 否 | 同 proxy |
| `captureMode`(per-provider) | `config.captureMode` 硬编码 + env `NETWORK_CAPTURE` | **提取时实时**（`BaseWebChatAdapter:381/427`） | ✅ 是 | 改 `config.captureMode` → 下次提取生效，无需重启 |
| `debug`(`AIRUNTIME_DEBUG`) | env | 每条日志调用时（`adapter:58`/`extractor:26`） | ✅ 是（若改走 settings 对象） | 路由到 settings 对象即热生效 |
| `httpPort` | env `AIRUNTIME_HTTP_PORT` | 启动定死 8787（§8） | ❌ 且不应改 | 固定 8787，GUI 只读/隐藏 |
| `offscreen`/`stealth`/`headless` | launch opts | launch | ❌ | 运行模式，非用户设置（可只读展示） |

> 结论：**可热更新项 = captureMode、debug**；**需重启项 = proxy、proxyBypass**；**只读/隐藏项 = httpPort、运行模式**。GUI 必须按此项级标注「生效方式」，不能让用户猜。

---

## 4. 架构方案（薄包装，守 §8.1）

### 4.1 新建 settings 持久化层
- `src/config/settings.ts`：`SettingsStore` 读写 `data/settings.json`（结构含 `proxy`、`proxyBypass`、`captureMode: Record<provider, mode>`、`debug`）。
- `data/settings.json` 加 `.gitignore`（含代理地址属运行时配置；**绝不存凭据**）。
- **优先级定死**（对齐端口既有规则 CLI > env）：`CLI --flag` > `data/settings.json` > `env 默认值`。GET 返回「有效值」，PUT 持久化用户显式意图。
- **provenance 字段（Claude 预警①的延伸）**：因优先级 `CLI > settings.json > env`，用户若通过脚本/历史习惯带了 `AIRUNTIME_PROXY`，`settings.json` 会**覆盖**它——这与"环境变量是唯一来源"的旧心智相反。GET 必须为每个配置项附 `source: 'cli' | 'settings.json' | 'env'`，明确"当前生效值来自哪一层"，避免"我明明设了环境变量怎么没生效"的困惑（见 §4.2）。

### 4.2 GET 端点（充实现有 stub）
聚合各有效值 + 附 `requiresRestart` 标记（哪些项 pending 重启）+ 每项 `source` provenance（来自哪一层，见 §4.1）：
```ts
GET /api/settings → {
  proxy:        { value, source: 'cli'|'settings.json'|'env', requiresRestart: boolean },
  proxyBypass:  { value, source, requiresRestart: boolean },
  captureMode:  { deepseek:{value:'primary',source}, qwen:{...}, chatgpt:{...}, claude:{...}, gemini:{value:'shadow',source} },
  debug:        { value: boolean, source },
  pendingRestart: { proxy: boolean },   // 用户改了 proxy 但还没重启
}
```
- `source` 用于正向告诉用户"当前生效值来自 CLI / settings.json / env"，让优先级覆盖可见、可排查（尤其 proxy 被 settings.json 覆盖 env 的困惑场景）。
- `captureMode` 每项带 `source`（config 硬编码 / settings.json 覆盖 / env NETWORK_CAPTURE）。

### 4.3 PUT 端点（薄包装 `core.applySettings(patch)`）
按项分类处理，**绝不假装热生效**：
- **captureMode**：直接写回各 `adapter.config.captureMode`（已有引用通道，热生效）。gemini 翻 `primary` 需 GUI 二次确认 + 风控警告（见 §5 R3）。
- **debug**：切到 settings 对象读取（小改 `adapter:58`/`extractor:26` 读取点，热生效）。
- **proxy / proxyBypass**：持久化 + 置 `pendingRestart.proxy = true`，**不自动重起 browser**（避免打断在途 `run`）；返回 `{ ok:true, requiresRestart:true }` 让 GUI 显式提示「需重启浏览器/服务后生效」。

**captureMode 单次 run 内边界（已读代码确认，Claude 预警②延伸）**：
`resolveCaptureMode()` 在一次 `run`（`ExecutionEngine.execute`，`ExecutionEngine.ts:9-28`）内被调**至少 2 次**：① `beginNetworkCapture`（`:17`→`BaseWebChatAdapter:381`，决定**是否挂网络监听**）② `captureAnswer`（`:20`→`:427`，决定**提取权威源**）。两次之间隔着 `sendPrompt`+`waitForResponse`（真实 LLM 流式常达数秒~数十秒）。→ **用户中途改 captureMode 可在单次 run 内造成不一致**：
- `off → primary` 中途切：`begin` 时未挂监听，`capture` 读 primary 但 `netListener` 为 null → 立刻 `network-fallback` 到选择器文本（用户以为拿网络权威、实际拿选择器）。**无崩溃，但语义不一致**。
- `primary → shadow` 中途切：监听已挂但提取用选择器为权威，良性忽略网络。
→ **修复方向（实现时落实，非阻塞）**：在 `execute()` 开头 snapshot 一次 captureMode，传给 `beginNetworkCapture`/`captureAnswer` 复用，使"改了下次 run 才生效"精确成立、杜绝 run 内翻转。GUI 文案维持"下次 run 生效"，不改"立刻生效"的误导。
→ **snapshot 时机隐含假设（Claude 补充，实现时定）**：snapshot 取在 `execute()` 开头，若用户在 **prompt 已发出、流式响应期间** 改 captureMode，本次 run 会按旧值完整跑完（预期行为）。需 GUI 给可见反馈（保存成功 toast 已含"下次 run 生效"；captureMode 项旁常驻标注"更改于下次对话生效"），避免"改了没生效"的困惑。**不做** run 内实时横幅（过度设计）——设置面板本就不在 run 进行中常开，toast + 常驻标注已覆盖。

### 4.4 重启路径（用户触发，安全）
- GUI「重启浏览器」按钮 → `control/stop` → `core.start()` 自动合并 `settings.json` 的 proxy 进 `this.opts` → `control/start`。
- 可选增强：`core.applyProxyAndRelaunch()` 串联 `stop/改 opts/start`（待实现时定，不扩大范围）。
- 在途 `run` 会中断（browser 关闭）——GUI 需在重启前提示「进行中的任务将中断」。

### 4.5 GUI 设置面板（renderer）
- 分组：网络（proxy 输入 + 重启徽标）/ 捕获（每 provider `captureMode` 下拉 off/shadow/primary，gemini 带警告）/ 调试（debug 开关）。
- 「保存」→ PUT → 成功按 `requiresRestart` 显示「需重启」提示 或 「已即时生效」toast。
- **每项旁标注生效方式**（热更新 / 需重启），落实 Claude 预警②。

### 4.6 守 §8.1
`SettingsStore` 是薄层；`core.applySettings` 不改 login/run/watch 内核；captureMode 覆盖只动已存在的 `config` 字段；proxy 重启走既有 `stop/start`。

---

## 5. 风险表（对齐 Claude 两点预警）

| # | 风险 | 来源 | 对策 |
|---|---|---|---|
| R1 | **proxy 热更新无效**：env/launch-time，运行中改对已 launch browser 无效果，用户改了没反应 | Claude 预警①（同 Step 3 offscreen 坑） | PUT **不假装热生效**，返回 `requiresRestart` + GUI 显式提示；绝不能「改了静默无效」 |
| R2 | **captureMode 改了何时生效不清**：用户不知哪些立刻生效、哪些要重启 | Claude 预警② | GUI **逐项标注**生效方式；captureMode/debug 热生效、proxy 需重启（见 §3） |
| R3 | **gemini 翻 primary 复现 429**：风控暂缓是项目决策，GUI 放开可能复活旧问题 | decisions-log §1 | gemini `captureMode` 默认锁 `shadow`；GUI 翻 primary 强制二次确认 + 风控警告文案（定位为「警告而非阻止翻转」——用户故意确认后仍需能关联到根因，见下） |
| R7 | **429 难关联到 gemini-primary**：确认翻 primary 后真撞 429，用户可能当成新故障排查 | Claude 预警③（顺手项，非阻塞） | 在 429 错误处理路径：若 `provider==='gemini' && captureMode==='primary'`，补提示「该错误可能与 gemini primary 模式的已知风控限制有关，参见 decisions-log §1」。实现阶段顺手做，没时间先做进 §12 |
| R4 | **settings.json 安全**：含代理地址属运行时配置，误提交/泄露 | 运行时文件 | `.gitignore` 加 `data/settings.json`；绝不存凭据 |
| R5 | **settings.json 与 env 优先级冲突** | 多来源 | 定死 `CLI > settings.json > env`（§4.1），实现时落到代码 |
| R6 | **写文件被沙箱 safe-delete/rename 拦截** | decisions-log §10 | 写 `data/settings.json` 走 node `fs.writeFileSync`（open/write 非 rename），绕开拦截 |

---

## 6. 验证步骤（headed，含真机确认）

- **T1 GET 结构**：返回 proxy / 各 provider captureMode / debug / `pendingRestart`，与 §4.2 一致。
- **T2 captureMode 热生效**：PUT `captureMode.chatgpt=shadow` → GET 反映 → 起一次 chatgpt run → 提取走 shadow（**无需重启即生效**，验证 R2 热路径）。
- **T3 proxy 不假装热生效**：PUT `proxy` 改地址 → 返回 `requiresRestart:true`、GET `pendingRestart.proxy=true`；常驻 browser 仍用旧 proxy（验证 R1：没偷偷生效）。
- **T4 重启路径生效**：点 GUI「重启」→ `stop+start` → 新 browser 用新 proxy；GET `pendingRestart.proxy` 清 `false`（验证重启路径）。
- **T5 debug 热生效**：PUT `debug=true` → 后续日志带 debug 输出（验证热路径）。
- **T6 gemini 防护（反向）**：PUT `captureMode.gemini=primary` → 弹二次确认 + 风控警告；确认后写盘但标注「风控未稳」（验证 R3）。
- **自动 harness**：仿 `verify-step4-login.ts` 自管 Core + `SettingsStore`，T1-T5 可免真人；T4 重启路径需 headed（开/关 browser）。

---

## 7. 与 §8.1 边界

- `SettingsStore` 薄层；`core.applySettings` 不重构 login/run/watch；captureMode 覆盖复用现有 `config` 字段（已存在通道）；proxy 重启走既有 `stop/start`。
- 不为「GUI 关闭后 CLI 仍连」等未验证场景做跨平台常驻（decision §5 已否）。

---

## 8. 建议实现顺序（非代码，落地时遵循）

1. `SettingsStore` + GET/PUT 接线（含 `requiresRestart` 标记、`.gitignore` 加规则）。
2. captureMode / debug 热生效接线（写回 `config` + 改读取点）。
3. proxy 持久化 + 重启路径 + GUI「重启」按钮。
4. GUI 设置面板渲染（分组 + 每项生效方式标注）。
5. gemini 防护 + T1-T6 验证（自动 harness + headed 真机）。

---

## 12. 已知限制（预备阶段即留痕，对齐「已知风险入档」要求）

- **proxy 改了必须重启浏览器才生效**（launch-time 限制，非缺陷）；GUI 显式提示，不假装热生效。
- **gemini `captureMode` 默认锁 shadow**（Google 风控），放开需用户二次确认 + 警告。
- **settings.json 优先级**：`CLI flag > settings.json > env`（实现时定死，见 R5）。
- **重启 browser 会中断在途 `run`**；GUI 重启前提示。
- **captureMode 单次 run 内一致性**：实现时在 `execute()` 开头 snapshot 一次 captureMode 复用，避免 run 内翻转（代码已确认 `resolveCaptureMode` 在 begin/capture 各调一次，间隔含 LLM 流式耗时）；GUI 文案维持"下次 run 生效"。
- **429 难关联 gemini-primary（顺手项）**：若 `gemini && captureMode==='primary'` 撞 429，错误路径补提示关联 decisions-log §1（R7，非阻塞）。
- stdin 已知风险（Step 4 §12 已记）仍待后续 `fromGui` 分支修复，与本 Step 无耦合。
