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

## 6. ③ `POST /:name/login/confirm` —— 强制保存兜底 + 校验闸

**Claude 闸**：此按钮本质是「绕过自动验证、相信用户自我报告」。若无条件保存，会把可能无效的 session 写进 `data/sessions/{provider}.json`（三态聚合判 `never_logged_in vs online/expired` 的依据），导致 GUI 显 `online` 但真实调用失败且难追查。**因此保存后必须跑一次 `checkSessionValid` 终检，失败明确报错、不静默相信。**

实现：`RuntimeCore.confirmLogin(provider): Promise<{ok:boolean; reason?:string}>`
- 开独立 headed 浏览器（同 login 模型）→ `gotoLogin/home` → `await adapter.checkSessionValid(page)`；
- 有效 → `SessionManager.save(ctx, provider)` + 触发 `reloadContext` + 返回 `{ok:true}`；
- **无效 → 返回 `{ok:false, reason:'登录态校验未通过，未保存。请确认已真正登录后再点保存。'}`，绝不写盘。**
- server 端点：`const r = await this.core.confirmLogin(name); return this.json(res, r);`（GUI 按 `r.ok` 分支，失败时显式红字报错）。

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

---

## 10. 验证手册（headed，沿用 Step 3 纪律：harness 抓日志/JSON + 人工 GUI）
- **harness 自动（我能直接读）**：
  1. POST `/login` → 返回 `started:true` ✅；
  2. SSE `loginStatus` 出现 `in_progress`→`done`（成功路径）/ `error`（关窗路径）✅；
  3. `reloadContext` 后该 provider `liveStatus` 翻 `online` ✅（harness 校验 watcher 状态变化）；
  4. `/login/confirm` 在**无效态**返回 `{ok:false}` 且**不写盘** ✅（构造坏 session 验证）；
  5. `/login/confirm` 在**有效态**返回 `{ok:true}` 且写盘 ✅。
- **人工 GUI**（用户带屏机器）：真实登录某 provider → 三态翻 `online`（截图对账）+ 确认 monitor 窗口仅该 provider 一次无异常闪烁。

---

## 11. 提交计划 / 进度表更新（呼应新纪律：文档更新范围 = 代码合并范围）
- 本计划文档随 **实现 commit 一同入库**（不在单独 commit 滞后）；实现 commit 同时更新 `README.md` 阶段表 P5 由「Step1-3 完成」→「Step1-4 完成（剩设置面板）」，并锚定本实现 commit SHA。
- 提交集预览（实现时最终确认）：`SessionWatcher.ts`(reloadContext + 构造改) / `RuntimeCore.ts`(login onSaved + confirmLogin + watchSession 改) / `RuntimeHttpServer.ts`(login 转发+loginStatus+confirm 端点) / `renderer.ts`(GUI 按钮+SSE) / `verify-step3-review.ts`(构造签名适配) / `p5-step4-login-plan.md`(本计划) / `README.md`(阶段表)。
- 严守 review-first：实现后先展示 diff + tsc 结果，用户确认再 commit+push（分支 `master`）。

---

## 12. 已知限制 / 待确认
- 自动检测不可靠的 provider 依赖 `confirm` 兜底；若连 `confirm` 都点错，仍可能存坏文件 —— 但已加 `checkSessionValid` 终检闸，把「用户误点」风险压到最低。
- 设置面板（Step 5，`/api/settings` 当前 501）不在本 Step 范围，后续 PR。
