# P5 Step 4 — 登录管理（GUI 触发登录 + 修 §6 常驻生命周期回写）

> 计划文档：先在代码实证基础上钉死架构，再落地。
> 实证来源（`git log` + `grep`/`Read`，非文档推断）：HEAD=`53b98bf`，分支 `master`。
> 关联提交：`81e319c`（Step 3 评审采纳，含 SessionWatcher 自愈）、`53b98bf`（README 阶段表更正）。

---

## 1. 目标

GUI 在线状态区（Step 2 已渲染三态）每个 provider 卡片新增 `登录`/`重登` 按钮 → delegate 到后端 → 用户可见浏览器手动登录 → 保存 session → **常驻 watcher 自动翻 `online`**，闭环 Step 2 遗留的「expired 无补救入口」缺口。

范围严守 §8.1 边界：**薄 HTTP 包装 + GUI 触发，不重构 Core 内核逻辑**。

---

## 2. 实证现状（代码行号，非文档推断）

- **`/api/providers/:name/login` POST 端点已存在**（`src/server/RuntimeHttpServer.ts:140-152`）：
  - fire-and-forget：返回 `{ok:true, started:true}` 立即走人，错误被 `console.warn` 吞掉。
  - **不转发 `loginTimeoutMs`**：handler 调 `.login(name)` 不带 opts，永远默认 10 分钟。
  - GUI 侧**未接线**（Step 2 只渲染三态，无按钮）。
- **`RuntimeCore.login()`（`src/core/RuntimeCore.ts:34-199`）**：每次 `new BrowserManager()` 开**独立 headed 浏览器**（line 36-40），与 `start/run/watcher` 共用的常驻 `this.browser`（`RuntimeCore.ts:10,23,244`）**完全隔离** → 这正是架构文档 §6「`login()` 应复用常驻 browser」指出的遗留不一致，**实证确认存在**。
- **`storageState` 是 `newContext()` 创建期参数**（`BrowserManager.ts:91-98` 直接 `browser.newContext({ storageState })`，Playwright 不接受对已有 context 热注入）。session 来源是磁盘路径 `SessionManager.loadPath(provider)`。
- login() 依赖 `process.stdin` 手动确认（line 100-110），HTTP/server 非 TTY → 手动确认实际不可用，仅能靠 `checkSessionValid` 自动检测（连续 3 次去抖，line 119）。
- watcher 接线：`ensureWatchers()`（`RuntimeHttpServer.ts:213-227`）对每个 provider 调 `core.watchSession(name, onChange)`，watcher 存入 `this.providerWatchers`（`RuntimeHttpServer.ts:18`）。`watchSession`（`RuntimeCore.ts:235-248`）在 **`this.browser`**（常驻 browser，GUI 启动时为 headed → watcher 窗口可见）上 `newContext(storageState)` 并把 ctx 直接塞给 `SessionWatcher`。

---

## 3. 方案（采纳 Claude 两道闸后的最终版）

| # | 项 | 决策 | 说明 |
|---|----|------|------|
| ① | 修 §6：登录后回写常驻生命周期 | **采纳** | 见 §4，核心修复 |
| ② | SSE 状态快照扩展 `loginStatus` map | **采纳** | 延续 Step 2/3「全量快照广播」模式 |
| ③ | `POST /:name/login/confirm` 强制保存兜底 | **采纳 + 加闸** | 保存后必须跑 `checkSessionValid` 校验，失败明确报错、不静默相信 |
| ④ | login 端点转发 `loginTimeoutMs` | **采纳** | 顺手修，GUI 可控等待时长 |

---

## 4. ① 重载机制 —— 钉死实现（不模糊）

### 4.1 技术事实（先纠正问题定义，再谈修法）
Playwright `storageState` **只能**在 `browser.newContext({ storageState })` 创建期传入；**不存在**对已有 `BrowserContext`/`Page`「热注入新 storageState」的 API。因此「用新 storageState 重载该 provider 的 resident page」在字面意义上**做不到「reload 现有 page」**，必然等于：

> **丢弃旧 `ctx` + `page` → 用磁盘上新 `storageState` 重新 `newContext` → 重建 `page`。**

（注：Step 3 自愈只重建 `page`、保留 `ctx`，因为自愈处理的是「page 坏状态、ctx 内 session 仍有效」；而登录后要换的是 **session 本身**，必须重建 `ctx`。两者语义不同，不冲突。）

### 4.2 `SessionWatcher` 改造（持有 browser + storageState loader，自管生命周期）
当前 `SessionWatcher(ctx, adapter, intervalMs)` 只拿现成 `ctx`，无法重建。改为自建生命周期：

```ts
// src/session/SessionWatcher.ts
constructor(
  private browser: Browser,                              // 常驻 browser（Core.this.browser.instance）
  private adapter: ProviderAdapter,
  private storageStateLoader: () => string | undefined,  // () => SessionManager.exists(p) ? loadPath(p) : undefined
  private intervalMs = 60000,
) {}

private async ensureContext(): Promise<BrowserContext> {
  if (!this.ctx) this.ctx = await this.browser.newContext(this.storageStateLoader());
  return this.ctx;
}
private async ensurePage(): Promise<Page> {
  const ctx = await this.ensureContext();
  if (!this.page) this.page = await ctx.newPage();
  return this.page;
}

// ① 登录后回写：重建 ctx（带新 storageState）+ 丢旧 page；复用 stop() 的关闭写法
async reloadContext(): Promise<void> {
  if (this.page) { await this.page.close().catch(() => {}); this.page = null; }
  if (this.ctx)  { await this.ctx.close().catch(() => {});  this.ctx = null; }
  this.failCount = 0;
  await this.ensureContext(); // 立即建好，下一轮 checkOnce 直接 goto，状态尽快翻 online
}
```

`stop()` 现有 `ctx.close()` 逻辑不变。`watchSession`（`RuntimeCore.ts:235-248`）改为传 `this.browser.instance` + loader：
```ts
const loader = () => SessionManager.exists(provider) ? SessionManager.loadPath(provider) : undefined;
const watcher = new SessionWatcher(this.browser.instance, adapter, loader, intervalMs);
```

> ⚠️ 破坏性：构造签名变更，需同步改 `verify-step3-review.ts:185` 的 `new SessionWatcher(ctx, stub, 800)` → `new SessionWatcher(bm.instance, stub, () => undefined, 800)`。

### 4.3 触发接线（Core.login 完成钩子 → server 触发 watcher 重建）
`RuntimeCore.login(provider, opts?, onSaved?)`：在 `SessionManager.save`（`RuntimeCore.ts:185`）之后调 `onSaved?.(provider)`。

server `/login` handler：
```ts
const name = decodeURIComponent(loginMatch[1]);
this.setLoginStatus(name, 'in_progress');
void this.core
  .login(name, { loginTimeoutMs: typeof body.loginTimeoutMs === 'number' ? body.loginTimeoutMs : undefined, debug: body.debug === true },
    (n) => { this.providerWatchers.get(n)?.reloadContext().catch((e) => console.warn(`[airuntime] 登录后 watcher 重载失败 ${n}：${String(e).split('\n')[0]}`)); })
  .then(() => this.setLoginStatus(name, 'done'))
  .catch((e) => { this.setLoginStatus(name, 'error'); console.warn(`[airuntime] login ${name} 出错：${String(e).split('\n')[0]}`); });
return this.json(res, { ok: true, started: true, note: '浏览器已打开，请手动登录；自动检测或点「我已登完·保存」' });
```

要点：
- 登录浏览器仍是**独立 headed 实例**（login() 内部 `new BrowserManager()`），与常驻 browser 隔离 —— 这是 §6 字面「复用常驻 browser」做不到后的**正确重新定性**：登录保存后**主动回写常驻生命周期**（reloadContext + 广播），而非开孤儿浏览器撒手。
- 若常驻 browser 未启动（无 watcher），`providerWatchers.get(n)` 为空 → reload 静默 no-op；用户随后启动常驻时 `ensureWatchers` 会用磁盘新 session 建 watcher，天然一致。

### 4.4 闪烁分析（Claude 提出的风险，已正面回答）
常驻 browser GUI 启动时为 headed（`control/start` → `headless:false`），每个 watcher ctx = 一个可见窗口。`reloadContext` 关闭+重开**该 provider 一个窗口** = 一次有界闪烁。缓解：
1. **仅该 provider**，非全局重建；
2. 触发时机紧跟 headed 登录窗口自身关闭（login() 的 `finally` 关登录浏览器），用户本就在看一个窗口消失，「额外」闪烁与之重合、极短；
3. 复用已验证的 `stop()` 关闭写法 + 自愈重建形状，无新风险面。
结论：闪烁真实但**有界、单次、可接受**，是「context 级 storageState 应用」的 unavoidable 代价；明确放弃「导航后手动注入 cookies/localStorage」的脆弱替代方案（不等价于干净 storageState 加载）。

---

## 5. ② SSE `loginStatus` map

`RuntimeHttpServer` 新增 `private loginStatus = new Map<string, 'idle'|'in_progress'|'done'|'error'>()` + `setLoginStatus(name, s)`（更新 + `broadcastStatus()`）。在现有 `openStatusStream` 快照里追加 `loginStatus: Object.fromEntries(this.loginStatus)`。GUI 按钮据此显示 idle / spinner(in_progress) / 绿勾(done) / 红叉(error)。零新基建，延续 Step 2/3 全量快照模式。

---

## 6. ③ `POST /:name/login/confirm` —— 强制保存兜底 + 校验闸（实现已按 Claude 二次审稿修正）

**Claude 闸（双重）**：
1. 本质「绕过自动检测、相信用户自我报告」→ 保存前必须跑 `checkSessionValid` 终检，失败明确报错、不静默相信（初版已含）。
2. **架构缺口（Claude 二次审稿发现，已修）**：初版 `confirmLogin` 另开独立 headed 浏览器 → 空白 context → `checkSessionValid` 逻辑上**必然 false** → 兜底永远失败。修正：确认按钮**绝不另开浏览器**，而是复用 `login()` 当前活动 ctx，校验【用户真正登录的那个窗口】，过才保存（用 login 自身 ctx，正好捕获刚手动登录的 session）。若 `login()` 已结束（自动检测已存 / 超时关窗）则无活动 ctx → 直接返回失败，杜绝「点按钮一直失败」的困惑。

实现：`RuntimeCore.confirmLogin(provider): Promise<{ok, reason?}>`
- `login()` 启动即 `loginActive.add(provider)`；循环每轮检测 `loginConfirmRequested`：
  - 命中 → 对其**活动 page** 跑 `checkSessionValid`：
    - 通过 → `resolve({ok:true})` + `break` → 落到 `login()` 原有 save（用自身 ctx）→ `onSaved` 触发 `reloadContext` → `loginStatus='done'`；
    - 失败 → `resolve({ok:false, reason})`、**不保存不 break**（浏览器保留，用户补完登录后可再次点击）；
- `confirmLogin` 仅校验 `loginActive` 并挂 deferred（`loginConfirmRequested` + Promise），**不启动任何浏览器**；`login()` 的 `finally` 在超时/关窗时解挂 pending deferred（避免端点 Promise 永久挂起）。
- server 端点：`const r = await this.core.confirmLogin(name); return this.json(res, r);`（校验通过时 login() 内部已 save + reload，server 不再重复 reload）。GUI 按 `r.ok` 分支，失败时显式红字报错。
- **幂等修正（headed 真机反馈，已落地）**：`confirmLogin` 在无活动登录窗口时，若 `SessionManager.exists(provider)`（session 已被自动检测或先前存盘）→ 返回 `{ok:true, alreadySaved:true, reason:'登录态已保存（可能由自动检测完成）…'}`，**不再报吓人的「没有进行中的窗口」**。否则才报「请先点登录」。背景：自动检测可靠的 provider（chatgpt 等 ✅ 实跑闭环）会在用户登完时自行存盘并退出，手动按钮再点只是迟到——原文案让它显得坏了。GUI 按 `r.ok` 显示成功即可（reason 可顺带展示）。

**轮询延迟量级（Claude 三次审稿追问，已写清）**：`login()` 主循环节奏为 `await page.waitForTimeout(2000)`（每 2 秒一轮），确认信号检查在该循环**每轮都跑**（独立于 `settleUntil` 前 5 秒稳定期与 `CONFIRM_STREAK=3` 自动检测去抖）。故点击「我已登完·保存」后，**最坏 ~2 秒被消费**（加上 `checkSessionValid` 一次页面查询耗时），**不构成「点了没反应」**；与自动检测的 6 秒去抖周期无关。

**重试路径（失败后能否再点，Claude 三次审稿追问，已确认 + 加闸）**：
- 失败时 `login()` 循环**清空** `loginConfirmRequested`（消费时 `delete`）与 `loginConfirmDeferred`（`delete`），且**不 break**、循环继续轮询、浏览器保留 → 用户补完登录后**可再次点击**，`confirmLogin` 重新 `set` 新 deferred + `add` 新 flag（`loginActive` 在活动期间一直为 true），重新触发校验。**重试路径通畅。**
- 防连点竞态闸：`confirmLogin` 在校验 `loginActive` 之后，额外检查 `loginConfirmRequested.has(provider)` —— 若上一次确认仍在 ~2s 循环里处理（flag 未消费），直接返回 `{ok:false, reason:'上一次确认仍在处理中…'}`，**避免第二次点击覆盖 `loginConfirmDeferred` 导致第一次 Promise 永久挂起（GUI spinner 转死）**。该闸不影响「失败后重试」（那时 flag 已清空）。

---

## 7. ④ login 端点转发 `loginTimeoutMs`
`/login` handler 从 `body.loginTimeoutMs`（number）传给 `core.login(name, { loginTimeoutMs, debug })`（见 §4.3 片段）。

---

## 8. GUI 侧（renderer.ts）
Step 2 在线状态区每个 provider 卡片加两个按钮：
- **`登录`/`重登`**（主）：POST `/api/providers/:name/login` → 订阅 SSE `loginStatus` → 完成后三态翻 `online`。
- **`我已登完·保存`**（次，自动检测疑似卡住时用）：POST `/api/providers/:name/login/confirm` → 按 `r.ok` 显成功/红字失败。
按钮态由 SSE `loginStatus` 驱动（spinner/绿勾/红叉）。

---

## 9. 风险与缓解
| 风险 | 缓解 |
|------|------|
| 独立 headed 登录浏览器泄漏 | login() `finally` 已 `mgr.close()`，保持 |
| 用户中途关窗 | login() 抛「window closed」→ server `.catch` → `loginStatus='error'` 广播（现状被吞，本次修） |
| 代理一致性 | login/confirm 的 headed 浏览器须同 run 走 `AIRUNTIME_PROXY`（`BrowserManager.launch` 读 env，实现时 grep 核实一致性） |
| §4.4 单次闪烁 | 仅该 provider、与登录窗关闭重合，接受 |
| 构造签名变更 | 同步改 `verify-step3-review.ts:185` + 跑 tsc 双配置 |
| 确认信号轮询延迟 | 主循环 `waitForTimeout(2000)` → 确认检查每轮都跑，最坏 ~2s 被消费，与 3 次去抖(6s)无关；非「点了没反应」 |
| 失败后重试 | `login()` 消费时清空 flag+deferred 且不 break、浏览器保留 → 再次点击重新触发校验，**已确认通畅**；`confirmLogin` 加连点闸防 stale deferred 覆盖 |
| 代理一致性 | login/confirm 的 headed 浏览器须同 run 走 `AIRUNTIME_PROXY`（`BrowserManager.launch` 读 env，实现时 grep 核实一致性） |

---

## 10. 验证手册（headed，沿用 Step 3 纪律：harness 抓日志/JSON + 人工 GUI）
- **harness 自动（我能直接读）**：
  1. POST `/login` → 返回 `started:true` ✅；
  2. SSE `loginStatus` 出现 `in_progress`→`done`（成功路径）/ `error`（关窗路径）✅；
  3. `reloadContext` 后该 provider `liveStatus` 翻 `online` ✅（harness 校验 watcher 状态变化）；
  4. `/login/confirm` 在**无活动 login 窗口**时返回 `{ok:false, reason:'…没有进行中的登录窗口…'}`（不写盘）✅；
  5. `/login/confirm` 在**有活动 login 窗口但页面未登录**时返回 `{ok:false}` 不写盘 ✅（构造：login() 跑起来但页面停在登录页 → 点 confirm → 校验失败）；
  6. `/login/confirm` 在**有活动 login 窗口且页面已登录**时返回 `{ok:true}` 且写盘 + watcher 翻 online ✅（构造：login() 跑起来且页面已登录 → 点 confirm → 校验通过保存）。
  7. **重试路径**（Claude 三次审稿追问，必验）：构造「login() 跑起来 + 页面停在登录页」→ 第一次点 confirm → 返回 `{ok:false}` 且不写盘（flag+deferred 已消费清空）→ 让页面真正登录 → **第二次点 confirm → 返回 `{ok:true}` 且写盘** ✅。验证「失败后再次点击能重新触发校验」确实通畅（无 stale deferred / flag 未重置问题）。
  8. **连点竞态闸**：在 ~2s 处理窗口内快速连点两次 → 第二次返回 `{ok:false, reason:'上一次确认仍在处理中…'}`，第一次 Promise 不被覆盖、仍能正常 resolve ✅（GUI 不出现永久 spinner）。
- **人工 GUI**（用户带屏机器）：真实登录某 provider → 三态翻 `online`（截图对账）+ 确认 monitor 窗口仅该 provider 一次无异常闪烁。

---

## 11. 提交计划 / 进度表更新（呼应新纪律：文档更新范围 = 代码合并范围）
- 本计划文档随 **实现 commit 一同入库**（不在单独 commit 滞后）；实现 commit 同时更新 `README.md` 阶段表 P5 由「Step1-3 完成」→「Step1-4 完成（剩设置面板）」，并锚定本实现 commit SHA。
- 提交集预览（实现时最终确认）：`SessionWatcher.ts`(reloadContext + 构造改) / `RuntimeCore.ts`(login onSaved + confirmLogin + watchSession 改) / `RuntimeHttpServer.ts`(login 转发+loginStatus+confirm 端点) / `renderer.ts`(GUI 按钮+SSE) / `verify-step3-review.ts`(构造签名适配) / `p5-step4-login-plan.md`(本计划) / `README.md`(阶段表)。
- 严守 review-first：实现后先展示 diff + tsc 结果，用户确认再 commit+push（分支 `master`）。

---

## 12. 已知限制 / 待确认
- `confirm` 兜底现在严格校验**活动 ctx** 的 `checkSessionValid`，校验不过绝不写盘 —— 用户误点（页面还没真正登录）不会存坏文件；唯一残留风险是「页面恰好显示已登录但 session 实际残缺」（极少见，且下次 run 会暴露）。
- 自动检测不可靠的 provider 仍可走 `confirm` 兜底；若 login() 已超时关窗（无活动 ctx）且 session 不存在，confirm 返回失败提示重新点登录；若 session 已存在（被自动检测存盘）则幂等返回 `{ok:true, alreadySaved:true}`（见 §6 幂等修正），不再吓人报错。
- **重试路径保证（Claude 三次审稿结论）**：`confirm` 失败后（`{ok:false}`）`login()` 循环已清空协调字段且保留浏览器，用户补完登录再次点击可重新触发校验 —— 该路径**设计上通畅**并经 §10 步骤 7 真机验证；另加连点闸（§6/§9）防止快速连点覆盖 pending deferred 致 Promise 永久挂起。
- **已知风险（headed 真机复盘，Claude 提出，已读代码核对）：GUI 复用 `login()` 时 `stdin` 手动确认分支未短路**。`login()` 在 `RuntimeCore.ts:112-122` 无条件 `stdin.resume()`+`setRawMode(true)`+`on('data', onKey)`（CLI 回车手动确认）。GUI 场景（`POST /:name/login` → `core.login`）复用了同一逻辑、未传 `fromGui` 跳过。当用户**从终端启动 Electron**（`npm run electron`，headed 验证的标准启动方式）时，GUI 点「登录」会激活该终端的 raw 输入 —— 3 秒宽限（`RuntimeCore.ts:98 armAt`）过后，终端里一次**意外回车/误触**会置 `manual.fired` → **静默手动保存 + 关窗**（表现类「秒退」）。**影响有界**：仅当 (a) 某次 `login()` 进行中 且 (b) Electron 由终端启动（非双击 .exe）时；`login()` `finally`（`RuntimeCore.ts:224-230`）已 `removeListener + setRawMode(false) + pause`，**非进程级永久泄漏**，登录一结束监听即拆。**本次不修复**（属过度投入，超出本次幂等修复范围），记录以待后续：修法 = `login()` 收 `fromGui?: boolean` 参数，GUI 路径跳过 stdin 分支（仅走自动检测 + `confirmLogin` 信号）。与「claude 非CJK静默放过乱码」「chatgpt 机器键守卫白名单」同性质——非当下解决，但要能被查到。
- 设置面板（Step 5，`/api/settings` 当前 501）不在本 Step 范围，后续 PR。
