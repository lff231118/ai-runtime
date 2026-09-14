import { BrowserManager, BrowserManagerOptions, resolveProxy } from '../browser/BrowserManager.js';
import { SettingsStore, type CaptureMode, type SettingsResponse, type SettingsPatch } from '../config/settings.js';
import { SessionManager } from '../session/SessionManager.js';
import { SessionWatcher, SessionStatus } from '../session/SessionWatcher.js';
import { ExecutionEngine } from '../execution/ExecutionEngine.js';
import { ProviderManager } from '../providers/ProviderManager.js';
import type { ProviderAdapter, CaptureAnswerResult } from '../providers/base.js';

/** Runtime Core：统一生命周期管理（核心层） */
export class RuntimeCore {
  private browser = new BrowserManager();
  private engine = new ExecutionEngine();
  private providers = new ProviderManager();
  private opts: BrowserManagerOptions = { headless: true, stealth: true };
  // Step 5：设置持久化层（薄包装，优先级 CLI/control 显式 opts > settings.json > env）。
  private settings = new SettingsStore();

  // Step 4 ③：手动确认（"我已登完·保存"）协调——复用 login() 的活动 ctx，绝不开新浏览器。
  // 初版 confirmLogin 另起空白浏览器 → checkSessionValid 必然 false → 兜底逻辑上永远失败；
  // 修正为复用 login() 活动 ctx（详见 confirmLogin 注释）。
  private loginActive = new Set<string>();
  private loginConfirmRequested = new Set<string>();
  private loginConfirmDeferred = new Map<string, (r: { ok: boolean; reason?: string }) => void>();

  /** 注册 Provider 适配器 */
  register(adapter: ProviderAdapter): void {
    this.providers.register(adapter);
    // #161 boot 回灌：把 settings.json 中持久化的 modelPin 写回 adapter.config，
    // 关闭「重启即失效」缺口。
    const stored = this.settings.modelPinFor(adapter.config.name);
    if (stored) {
      const clean: { model?: string; optionText: string } = { optionText: stored.optionText };
      if (typeof stored.model === 'string' && stored.model.length > 0) clean.model = stored.model;
      adapter.config.modelPin = clean;
    }
    // §23 boot 回灌（与 modelPin 同源、同处补齐）：captureMode 走完全相同的
    // applySettings / adapter.config 范式，此前同样缺 boot 期回灌 —— settings.json 里
    // 设的 captureMode 重启后会回落代码默认 CONFIG.captureMode。此处一并写回，
    // 与 modelPin 共用同一处初始化逻辑。
    const storedMode = this.settings.captureModeFor(adapter.config.name);
    if (storedMode) {
      adapter.config.captureMode = storedMode;
    }
  }

  /** 启动底层 Chromium（执行用，默认 headless）。
   *  代理合并优先级：显式 opts（CLI/control）> settings.json > env（env 由 BrowserManager.launch 内 resolveProxy 回落）。
   *  这样任何 start（初始或重启）都会应用 settings.json 里的代理（Step 5 §4.4 重启路径）。 */
  async start(opts?: BrowserManagerOptions): Promise<void> {
    const proxy = opts?.proxy ?? this.settings.proxy;
    const proxyBypass = opts?.proxyBypass ?? this.settings.proxyBypass;
    this.opts = { ...this.opts, ...opts, proxy, proxyBypass };
    await this.browser.launch(this.opts);
  }

  /**
   * 首次登录：打开可见浏览器，等待用户手动登录，保存 storageState。
   * 对应方案「GUI 登录管理」概念，MVP 阶段由 CLI 触发。
   *
   * 判定方式（任一满足即保存）：
   *  1) 自动检测：checkSessionValid 命中可见输入框且无登录按钮
   *  2) 手动确认：用户在终端按【回车】（最稳，彻底绕开选择器不确定性）
   */
  async login(
    provider: string,
    opts?: { timeoutMs?: number; debug?: boolean },
    onSaved?: (provider: string) => void,
  ): Promise<void> {
    const adapter = this.providers.get(provider);
    this.loginActive.add(provider);
    const mgr = new BrowserManager();
    // 关键修复：login 独立 BrowserManager 必须继承 settings 里的代理（与 start / 常驻 watcher 浏览器一致）。
    // 旧实现只传 headless/stealth，代理仅靠 AIRUNTIME_PROXY 环境变量兜底——GUI/EXE 进程无该环境变量时
    // resolveProxy 拿不到代理 → 直连 gemini 等站点 → ERR_CONNECTION_CLOSED（见 BrowserManager.resolveProxy）。
    // 而同期的常驻 watcher 浏览器因走 settings.proxy 能正常加载页面，于是出现「探测 offline 能连、
    // 但重新登录却 ERR_CONNECTION_CLOSED」的割裂现象（2026-09-11 真机复现）。
    await mgr.launch({
      headless: false,
      stealth: this.opts.stealth,
      proxy: this.settings.proxy,
      proxyBypass: this.settings.proxyBypass,
    });

    const ctx = await mgr.newContext();
    const page = await ctx.newPage();

    if (opts?.debug) {
      page.on('console', (m) => console.log(`[page:console] ${m.type()}: ${m.text()}`));
      page.on('pageerror', (e) => console.log(`[page:error] ${e.message}`));
      page.on('requestfailed', (r) =>
        console.log(`[page:reqfail] ${r.url()} :: ${r.failure()?.errorText ?? '?'}`),
      );
    }

    console.log(`[airuntime] 首次登录 ${provider}：浏览器窗口已打开，请在窗口内手动完成登录。`);
    console.log(
      `[airuntime] 登录成功判定：自动检测输入框出现；或你直接在终端按【回车】手动确认（推荐，最稳）。`,
    );
    const timeoutMs = opts?.timeoutMs ?? 600000; // 默认 10 分钟
    console.log(
      `[airuntime] 最长等待 ${((timeoutMs / 1000) | 0)} 秒；不够就加 --login-timeout 1200000。`,
    );

    // 窗口被用户手动关掉时立刻感知，不再傻等到超时
    let windowClosed = false;
    page.on('close', () => {
      windowClosed = true;
    });

    // 只导航到首页/登录入口，不等待输入框——未登录时会跳转 OAuth，等框会超时关页。
    // 关键：登录场景下导航失败**不能终止流程**。claude.ai / chatgpt.com 这类站点首跳
    // 常因代理瞬断失败，此时窗口已经开着，用户完全可以自己刷新或等链路恢复；
    // 直接 throw 会让进程退出、窗口瞬间消失，表现就是「还没弹出登录界面就关闭了」。
    try {
      await adapter.gotoLogin(page);
    } catch (e) {
      console.warn(
        `[airuntime] ⚠️ 自动打开 ${provider} 登录页失败：${String(e).split('\n')[0]}`,
      );
      console.warn(
        `[airuntime] 窗口保持打开——请在浏览器地址栏手动访问该站点完成登录（代理未生效时先挂上代理再刷新）。`,
      );
      console.warn(`[airuntime] 登录完成后回到本终端按【回车】即可保存。`);
    }

    const deadline = Date.now() + timeoutMs;
    const manual = { fired: false };
    // 宽限期：忽略启动瞬间 stdin 里的残留输入。
    // 用户敲完命令的那个回车、或上一条命令遗留的缓冲字节，会在 resume() 后立即触发 'data'，
    // 导致第一轮循环就「手动确认」→ 保存空 session → 关窗，看起来就像秒退。
    const armAt = Date.now() + 3000;
    const onKey = (chunk: Buffer) => {
      if (Date.now() < armAt) return; // 宽限期内的按键一律丢弃
      // 回车(\r/\n) 或 s/y 触发手动保存
      const c = chunk.toString();
      if (c === '\x03') {
        // raw 模式下 Ctrl+C 不再自动产生 SIGINT，手动处理，避免终端卡死
        console.log('\n[airuntime] 已取消登录。');
        process.exit(130);
      }
      if (c === '\r' || c === '\n' || c.toLowerCase() === 's' || c.toLowerCase() === 'y') {
        manual.fired = true;
      }
    };
    try {
      // 先排空缓冲区，再挂监听
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      while (process.stdin.read() !== null) {
        /* drain 残留输入 */
      }
      process.stdin.on('data', onKey);
    } catch {
      /* 非 TTY 环境（stdin 非交互）忽略手动确认，仅依赖自动检测 */
    }

    let polls = 0;
    let saved = false;
    let autoDetected = false;
    // 自动检测去抖：必须连续 3 次（约 6 秒）判定为已登录才采信。
    // 原因：未登录访问 claude.ai/new 这类地址时，页面会**先渲染聊天界面骨架**（含可见 contenteditable
    // 输入框），几秒后才重定向到 /login。单次检测正好撞进这个窗口就会假阳性——表现为
    // 「窗口刚弹出就判定成功并关闭」，还会存下一个根本没登录的空 session。
    const CONFIRM_STREAK = 3;
    let streak = 0;
    // 页面稳定期：跳过首个 5 秒内的检测，避开重定向/水合抖动
    const settleUntil = Date.now() + 5000;
    try {
      while (Date.now() < deadline) {
        if (windowClosed) {
          throw new Error(
            `浏览器窗口已被关闭，${provider} 登录态未保存。请重新执行 login 命令，并在登录完成后于终端按【回车】保存。`,
          );
        }
        if (manual.fired) {
          console.log(`[airuntime] 收到手动确认，立即保存登录态...`);
          break;
        }
        if (Date.now() >= settleUntil) {
          try {
            const ok = await adapter.checkSessionValid(page);
            streak = ok ? streak + 1 : 0;
            if (streak >= CONFIRM_STREAK) {
              autoDetected = true;
              console.log(`[airuntime] 自动检测到已登录（连续 ${CONFIRM_STREAK} 次确认，输入框可见且无登录入口）`);
              break;
            }
          } catch {
            /* 页面仍在加载/跳转中，下一轮再查 */
            streak = 0;
          }
        }
        // Step 4 ③：手动确认信号（"我已登完·保存"）——校验【本 login 的活动 ctx】，不另开浏览器；
        // 过才保存（用 login 自身 ctx，正确捕获用户刚手动登录的 session），失败明确报错、不写盘。
        // 本检查每轮循环都跑（line 191 的 waitForTimeout(2000) 决定节奏），最坏 ~2s 被消费，与 3 次去抖无关。
        // 失败分支不 break → 浏览器保留、flag+deferred 已清空 → 用户补完登录后可再次点击重新触发（重试通畅）。
        if (this.loginConfirmRequested.has(provider)) {
          this.loginConfirmRequested.delete(provider);
          const ok = await adapter.checkSessionValid(page).catch(() => false);
          const d = this.loginConfirmDeferred.get(provider);
          this.loginConfirmDeferred.delete(provider);
          if (ok) {
            autoDetected = true;
            d?.({ ok: true });
            break; // 落到下方 save（用 login 自身 ctx）→ onSaved → loginStatus done
          }
          // 校验失败：不保存、不 break，保留浏览器供用户补完登录后再次点击；deferred 已 resolve 失败。
          d?.({
            ok: false,
            reason: '登录态校验未通过，未保存。请确认已真正登录（且网站跳转完成）后再点保存。',
          });
        }
        if (polls > 0 && polls % 15 === 0) {
          // 每 30 秒提示一次当前状态，避免用户以为程序卡死
          console.log(
            `[airuntime] 等待中… 当前页面：${page.url().slice(0, 90)}（登完可随时按【回车】保存）`,
          );
        }
        if (opts?.debug && polls % 5 === 0) {
          console.log(`[airuntime] debug @ ${new Date().toLocaleTimeString()}`);
          const snap = adapter.debugSessionState
            ? await adapter.debugSessionState(page)
            : '(adapter 未实现 debugSessionState)';
          console.log(snap);
        }
        await page.waitForTimeout(2000);
        polls++;
      }

      if (Date.now() >= deadline && !manual.fired) {
        throw new Error(
          `登录 ${provider} 超时（${timeoutMs / 1000} 秒）。可加 --login-timeout 延长，或登录后在终端按【回车】手动保存。`,
        );
      }

      // 手动确认时做一次校验：不阻断（用户判断优先），但要明确告知可能存了未登录态，
      // 否则后续 run 会拿着无效 session 反复失败，且现象极难归因。
      if (!autoDetected) {
        const ok = await adapter.checkSessionValid(page).catch(() => false);
        if (!ok) {
          console.warn(
            `[airuntime] ⚠️ 手动确认时未检测到已登录特征（当前页面：${page.url().slice(0, 90)}）。`,
          );
          console.warn(
            `[airuntime]    仍会按你的确认保存；若之后 run 报未登录，请重跑 login 并确保登录完成后再按回车。`,
          );
        }
      }

      await SessionManager.save(ctx, provider);
      saved = true;
      // Step 4 ①：保存完成钩子——server 借此触发该 provider 的 watcher reloadContext，
      // 使常驻生命周期回写新 session（GUI 三态翻 online），而非开孤儿浏览器撒手。
      onSaved?.(provider);
      console.log(`[airuntime] ✅ ${provider} 登录态已保存到 data/sessions/${provider}.json`);
    } finally {
      try {
        process.stdin.removeListener('data', onKey);
        process.stdin.setRawMode?.(false);
        process.stdin.pause();
      } catch {
        /* ignore */
      }
      this.loginActive.delete(provider);
      // 解挂未决确认（超时/关窗场景），避免 /login/confirm 端点 Promise 永久挂起
      const pending = this.loginConfirmDeferred.get(provider);
      if (pending) {
        this.loginConfirmDeferred.delete(provider);
        this.loginConfirmRequested.delete(provider);
        pending({ ok: false, reason: '登录窗口已关闭或超时，未保存。请重新点「登录」。' });
      }
      await mgr.close();
    }
    void saved;
  }

  /**
   * 单次执行：加载持久化 Session → 执行 → 持久化最新 Session → 返回 Markdown。
   * 若未发现登录态，自动进入首次登录流程（headed）。
   * MVP 单实例串行；每次 newContext，互不污染。
   */
  async run(
    provider: string,
    prompt: string,
    opts?: { loginTimeoutMs?: number; debug?: boolean },
  ): Promise<{ markdown: string; truncated: boolean }> {
    if (!SessionManager.exists(provider)) {
      console.log(`[airuntime] 未找到 ${provider} 登录态，进入首次登录流程...`);
      await this.login(provider, { timeoutMs: opts?.loginTimeoutMs, debug: opts?.debug });
    }

    const adapter = this.providers.get(provider);
    const storageState = SessionManager.exists(provider)
      ? SessionManager.loadPath(provider)
      : undefined;

    const ctx = await this.browser.newContext(storageState);
    try {
      let result: CaptureAnswerResult | undefined;
      try {
        result = await this.engine.execute(ctx, adapter, prompt);
      } catch (e) {
        // Step 5 R7（顺手项）：gemini 翻 primary 后真撞 429，错误路径补提示关联已知风控限制，
        // 避免被当成一次新故障瞎查（decisions-log §1）。仅追加提示，不改错误本质。
        if (provider === 'gemini' && adapter.config.captureMode === 'primary' && /429/.test(String(e))) {
          throw new Error(
            `${String(e)}\n[提示] gemini 当前为 primary 捕获模式，可能触发 Google 风控 429（见 decisions-log §1）。` +
              '可考虑在设置面板将其改回 shadow。',
          );
        }
        throw e;
      }
      await SessionManager.save(ctx, provider); // 持久化最新登录态
      // 透传 truncated（网络硬上限兜底截断信号），供 HTTP 响应区分两种收尾路径（呼应硬性要求①）
      return { markdown: result?.text ?? '', truncated: result?.truncated ?? false };
    } finally {
      try {
        await ctx.close();
      } catch (e) {
        console.warn(`[airuntime] 关闭 context 时出错（不影响已返回的回复）：${String(e).split('\n')[0].slice(0, 100)}`);
      }
    }
  }

  /**
   * 启动在线状态周期探测（服务于 GUI 状态面板）。
   * 使用独立 context + 独立 page，不干扰执行引擎。
   */
  async watchSession(
    provider: string,
    onChange: (status: SessionStatus) => void,
    intervalMs = 60000,
  ): Promise<SessionWatcher> {
    const adapter = this.providers.get(provider);
    // Step 4 ①：watcher 自管生命周期——传 browser + storageState loader（每次读磁盘最新 session），
    // 登录后 reloadContext 重建 ctx 即自动应用新 storageState。
    const loader = () =>
      SessionManager.exists(provider) ? SessionManager.loadPath(provider) : undefined;
    const watcher = new SessionWatcher(this.browser, adapter, loader, intervalMs);
    watcher.start(onChange);
    return watcher;
  }

  /**
   * Step 4 ③：强制保存兜底（GUI「我已登完·保存」按钮）。
   * 关键修正（Claude 二次审稿）：**绝不另开浏览器**——新开浏览器是空白 context，checkSessionValid
   * 必然 false，兜底逻辑上永远失败。正确做法：复用 login() 当前活动 ctx，校验【用户真正登录的
   * 那个窗口】，过才保存（用 login 自身 ctx，正好捕获刚手动登录的 session），绝不写盘无效态。
   * 若 login() 已结束（自动检测已存 / 超时关窗），无活动 ctx → 直接返回失败，杜绝"点按钮一直失败"的困惑。
   */
  async confirmLogin(
    provider: string,
  ): Promise<{ ok: boolean; reason?: string; alreadySaved?: boolean }> {
    if (this.loginActive.has(provider)) {
      // 活动登录窗口存在：防连点竞态闸 —— 若上一次确认还在 ~2s 循环里处理（flag 未消费），
      // 直接拒绝新请求，避免第二次 confirmLogin 覆盖 loginConfirmDeferred → 第一次 Promise 永久挂起。
      // 失败后 flag 已被 login() 循环消费清空，故「失败后重试」不受此闸影响，可正常重新触发校验。
      if (this.loginConfirmRequested.has(provider)) {
        return {
          ok: false,
          reason: '上一次确认仍在处理中（约 1-2 秒），请稍候再点。',
        };
      }
      // 设请求并返回 Promise，由 login() 循环校验其活动 ctx 后 resolve（成功则顺便 save + 触发 watcher 重载）。
      return new Promise((resolve) => {
        this.loginConfirmDeferred.set(provider, resolve);
        this.loginConfirmRequested.add(provider);
      });
    }
    // 无活动登录窗口：区分「已存盘（自动检测或先前完成）」与「从未启动」。
    // 关键修正（headed 真机反馈）：自动检测可靠的 provider 会在用户登完时自行存盘并退出，
    // 此时再点 confirm 若仍报「没有进行中的窗口」会显得按钮坏了——实际是已完成，应友好返回。
    if (SessionManager.exists(provider)) {
      console.log(
        `[airuntime] confirmLogin ${provider}：无活动登录窗口，但 session 已存在 → 视为已完成（可能由自动检测存盘）`,
      );
      return {
        ok: true,
        alreadySaved: true,
        reason: '登录态已保存（可能由自动检测完成），无需重复保存。',
      };
    }
    return {
      ok: false,
      reason: '当前没有进行中的登录窗口，请先点「登录」完成手动登录后再保存。',
    };
  }

  /** 关闭底层 Chromium */
  async stop(): Promise<void> {
    try {
      await this.browser.close();
    } catch (e) {
      console.warn(`[airuntime] 关闭浏览器时出错（可忽略）：${String(e).split('\n')[0].slice(0, 100)}`);
    }
  }

  // ---- Step 5：设置面板（薄包装，严守 §8.1 边界）----

  /** GET /api/settings 聚合：有效值 + 来源 + pendingRestart（见 plan §4.2） */
  getSettings(): SettingsResponse {
    const envProxy = resolveProxy();
    const proxySource = this.settings.proxy
      ? 'settings.json'
      : envProxy
        ? 'env'
        : undefined;
    const proxyBypassSource = this.settings.proxyBypass
      ? 'settings.json'
      : envProxy
        ? 'env'
        : undefined;
    const proxyPending = this.settings.proxyPending;

    const captureMode: Record<string, { value: string; source: string }> = {};
    for (const name of this.providers.list()) {
      const adapter = this.providers.get(name);
      const effective = adapter.config.captureMode; // settings 覆盖已写回此处（热生效）
      let source: string;
      if (this.settings.captureModeFor(name)) source = 'settings.json';
      else if (process.env.NETWORK_CAPTURE) source = 'env';
      else source = 'config';
      captureMode[name] = { value: effective ?? 'shadow', source };
    }

    const modelPin: Record<string, { value: { model?: string; optionText: string } | null; source: string }> = {};
    for (const name of this.providers.list()) {
      const adapter = this.providers.get(name);
      const effective = adapter.config.modelPin ?? null; // settings 覆盖已写回此处（boot 回灌 / applySettings 热生效）
      const source = this.settings.modelPinFor(name) ? 'settings.json' : 'config';
      modelPin[name] = { value: effective, source };
    }

    const dbgVal = this.settings.debug ?? process.env.AIRUNTIME_DEBUG === '1';
    const dbgSource =
      this.settings.debug !== undefined
        ? 'settings.json'
        : process.env.AIRUNTIME_DEBUG === '1'
          ? 'env'
          : 'config';

    return {
      proxy: {
        value: this.settings.proxy ?? envProxy ?? null,
        source: proxySource,
        requiresRestart: proxyPending,
      },
      proxyBypass: {
        value: this.settings.proxyBypass ?? null,
        source: proxyBypassSource,
        requiresRestart: proxyPending,
      },
      captureMode,
      modelPin,
      debug: { value: dbgVal, source: dbgSource },
      pendingRestart: { proxy: proxyPending },
    };
  }

  /**
   * PUT /api/settings：分类处理，绝不假装热生效（plan §4.3 / R1）。
   * - captureMode：写回 adapter.config（已有通道，热生效，无需重启）。
   * - debug：设 settings + process.env（dbg/extractor 每次调用读 env → 热生效）。
   * - proxy / proxyBypass：仅持久化 + 置 pendingRestart，**不自动重启 browser**（避免打断在途 run）。
   */
  applySettings(patch: SettingsPatch): { ok: true; requiresRestart: boolean } {
    let requiresRestart = false;

    if (patch.captureMode && typeof patch.captureMode === 'object') {
      for (const [name, mode] of Object.entries(patch.captureMode)) {
        if (mode !== 'off' && mode !== 'shadow' && mode !== 'primary') continue;
        try {
          const adapter = this.providers.get(name);
          adapter.config.captureMode = mode; // 热生效：execute() 每次都读 config
          this.settings.setCaptureMode(name, mode);
        } catch {
          console.warn(`[airuntime] applySettings：未知 provider ${name}，跳过 captureMode`);
        }
      }
    }

    if (patch.modelPin && typeof patch.modelPin === 'object') {
      for (const [name, pin] of Object.entries(patch.modelPin)) {
        try {
          const adapter = this.providers.get(name);
          if (pin === null) {
            adapter.config.modelPin = undefined; // 不钉：还原出厂默认
            this.settings.setModelPin(name, null);
          } else if (pin && typeof pin === 'object' && typeof pin.optionText === 'string') {
            const clean: { model?: string; optionText: string } = { optionText: pin.optionText };
            if (typeof pin.model === 'string' && pin.model.length > 0) clean.model = pin.model;
            adapter.config.modelPin = clean; // 热生效：sendPrompt 每次读 config.modelPin
            this.settings.setModelPin(name, clean);
          }
          // 非法形状（缺 optionText 等）：忽略，不写回、不持久化
        } catch {
          console.warn(`[airuntime] applySettings：未知 provider ${name}，跳过 modelPin`);
        }
      }
    }

    if (typeof patch.debug === 'boolean') {
      this.settings.setDebug(patch.debug);
      process.env.AIRUNTIME_DEBUG = patch.debug ? '1' : '0'; // 热生效
    }

    if (typeof patch.proxy === 'string' || patch.proxy === null) {
      const next = patch.proxy === null ? undefined : patch.proxy;
      if (next !== this.settings.proxy) {
        this.settings.setProxy(next);
        requiresRestart = true;
        this.settings.markProxyPending();
      }
    }
    if (typeof patch.proxyBypass === 'string' || patch.proxyBypass === null) {
      const next = patch.proxyBypass === null ? undefined : patch.proxyBypass;
      if (next !== this.settings.proxyBypass) {
        this.settings.setProxyBypass(next);
        requiresRestart = true;
        this.settings.markProxyPending();
      }
    }

    return { ok: true, requiresRestart };
  }

  /**
   * 应用新代理并重启 browser（用户触发，非 PUT 自动）。
   * 顺序 stop → start（start 自动合并 settings.proxy）→ 清 pendingRestart。
   * 重启会中断在途 run（browser 关闭），由 GUI 重启前提示（plan §4.4）。
   */
  async applyProxyAndRelaunch(): Promise<void> {
    console.log('[airuntime] 应用新代理并重启浏览器（stop → start）');
    await this.stop();
    await this.start(); // 合并 settings.proxy
    this.settings.clearProxyPending();
    console.log('[airuntime] 浏览器已用新代理重启，pendingRestart 已清除');
  }

  // ---- P6 HTTP 端点状态暴露（只读 getter，非逻辑改动，严守 §8.1 边界）----

  /** 底层 Chromium 是否真实存活（用 Playwright isConnected，反映子进程是否还在）。
   *  取代旧的「对象存在即 true」判断——旧判断在浏览器被关闭/崩溃后仍谎报 running，
   *  导致 control/stop 广播 browserRunning:true、GUI 状态机与停按钮卡死（Step 3 真机反馈）。 */
  get isBrowserRunning(): boolean {
    return this.browser.isConnected();
  }

  /** 已注册的 provider 名称列表 */
  get providerNames(): string[] {
    return this.providers.list();
  }

  /** 某 provider 是否存在持久化登录态 */
  isLoggedIn(provider: string): boolean {
    return SessionManager.exists(provider);
  }
}
