import { BrowserManager, BrowserManagerOptions } from '../browser/BrowserManager.js';
import { SessionManager } from '../session/SessionManager.js';
import { SessionWatcher, SessionStatus } from '../session/SessionWatcher.js';
import { ExecutionEngine } from '../execution/ExecutionEngine.js';
import { ProviderManager } from '../providers/ProviderManager.js';
import type { ProviderAdapter } from '../providers/base.js';

/** Runtime Core：统一生命周期管理（核心层） */
export class RuntimeCore {
  private browser = new BrowserManager();
  private engine = new ExecutionEngine();
  private providers = new ProviderManager();
  private opts: BrowserManagerOptions = { headless: true, stealth: true };

  /** 注册 Provider 适配器 */
  register(adapter: ProviderAdapter): void {
    this.providers.register(adapter);
  }

  /** 启动底层 Chromium（执行用，默认 headless） */
  async start(opts?: BrowserManagerOptions): Promise<void> {
    this.opts = { ...this.opts, ...opts };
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
  async login(provider: string, opts?: { timeoutMs?: number; debug?: boolean }): Promise<void> {
    const adapter = this.providers.get(provider);
    const mgr = new BrowserManager();
    await mgr.launch({ headless: false, stealth: this.opts.stealth });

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
      console.log(`[airuntime] ✅ ${provider} 登录态已保存到 data/sessions/${provider}.json`);
    } finally {
      try {
        process.stdin.removeListener('data', onKey);
        process.stdin.setRawMode?.(false);
        process.stdin.pause();
      } catch {
        /* ignore */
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
  async run(provider: string, prompt: string, opts?: { loginTimeoutMs?: number; debug?: boolean }): Promise<string> {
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
      const result = await this.engine.execute(ctx, adapter, prompt);
      await SessionManager.save(ctx, provider); // 持久化最新登录态
      return result;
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
    const storageState = SessionManager.exists(provider)
      ? SessionManager.loadPath(provider)
      : undefined;
    const ctx = await this.browser.newContext(storageState);
    const watcher = new SessionWatcher(ctx, adapter, intervalMs);
    watcher.start(onChange);
    return watcher;
  }

  /** 关闭底层 Chromium */
  async stop(): Promise<void> {
    try {
      await this.browser.close();
    } catch (e) {
      console.warn(`[airuntime] 关闭浏览器时出错（可忽略）：${String(e).split('\n')[0].slice(0, 100)}`);
    }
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
