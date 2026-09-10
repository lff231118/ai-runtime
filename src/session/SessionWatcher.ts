import type { BrowserContext, Page } from 'playwright';
import type { BrowserManager } from '../browser/BrowserManager.js';
import type { ProviderAdapter } from '../providers/base.js';

export type SessionStatus = 'online' | 'offline' | 'unknown';

/**
 * 在线状态探测（服务于 GUI 状态面板）。
 *
 * 设计要点（来自方案 4.1 / 5.4）：
 *  - 与 Execution Engine 完全独立，使用**独立的 page 实例**，不共用执行调用时的 page
 *  - 轻量：定期打开页面判断跳转登录页，不真正发 prompt
 *  - 归属 Session Manager 层，不进 Execution Engine
 */
export class SessionWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private last: SessionStatus = 'unknown';
  // Step 3 Option B：常驻 page，避免每轮开页→关页导致的窗口闪关（P5 Step 3 真机反馈）。
  // 每个 provider 一个 page，首次探测时创建，之后每轮只 goto 复检；stop() 时关闭。
  private page: Page | null = null;
  // Step 4：ctx 改为自管。storageState 是 newContext 创建期参数（Playwright 不可热注入），
  // 登录后需用磁盘新 storageState 重建 ctx（reloadContext），故持有 ctx 引用。
  private ctx: BrowserContext | null = null;
  // 自愈：常驻 page 可能进入坏状态（导航卡死 / crash / 被重定向），若连续探测异常达阈值则
  // 丢弃并重建 page，避免坏状态永久静默卡死状态面板（Claude 评审组合风险，已采纳）。
  private failCount = 0;
  private static readonly FAIL_THRESHOLD = 3;

  /** 连续探测失败次数（unknown 累积；探测成功或明确 offline 时清零 —— 见 checkOnce）。
   *  用途：让上层区分「尚未探测」与「连续探测失败（风控 / 断网 / 页面坏状态）」。
   *  背景：HTTP 三态聚合把 unknown 乐观映射为 online（防误报过期），副作用是探测持续失败时
   *  GUI 一直显示绿点「在线」而无法分辨（gemini 撞 Google 风控即此场景）。暴露该计数后
   *  GUI 可在连续失败时改显示黄点「探测失败」，补齐这一盲区。 */
  get probeFailStreak(): number {
    return this.failCount;
  }

  /**
   * Step 4：改为自管生命周期——持有 browser + storageState loader，自行创建/重建 ctx。
   * loader 每次读取磁盘最新 session 路径，登录后重建 ctx 即自动应用新 storageState。
   */
  constructor(
    private browser: BrowserManager,
    private adapter: ProviderAdapter,
    private storageStateLoader: () => string | undefined,
    private intervalMs = 60000,
  ) {}

  private async ensureContext(): Promise<BrowserContext> {
    if (!this.ctx) this.ctx = await this.browser.newContext(this.storageStateLoader());
    return this.ctx;
  }

  /** 首次探测时创建常驻 page，之后复用（不重复开/关窗口）；坏状态达阈值由 checkOnce 丢弃重建 */
  private async ensurePage(): Promise<Page> {
    const ctx = await this.ensureContext();
    if (!this.page) this.page = await ctx.newPage();
    return this.page;
  }

  /** 单次探测：复用常驻 page 跳首页，判断当前是否仍在线（未跳登录页） */
  async checkOnce(): Promise<SessionStatus> {
    // ensurePage 也包在 try 内：newPage 抛错若漏出会成 setInterval 的未捕获 rejection。
    try {
      const page = await this.ensurePage();
      await page.goto(this.adapter.config.homeUrl, { waitUntil: 'domcontentloaded' });
      const online = await this.adapter.checkSessionValid(page);
      this.failCount = 0; // 成功即清零连续失败计数
      return online ? 'online' : 'offline';
    } catch {
      // 单次异常（导航卡死 / page 坏状态 / newPage 失败）：累计连续失败次数。
      this.failCount++;
      if (this.failCount >= SessionWatcher.FAIL_THRESHOLD && this.page) {
        // 达阈值：丢弃常驻 page，下一轮 ensurePage 会重建，实现自愈；
        // 重置计数避免刚重建的 page 立刻再次被丢弃。
        // 注意：仅重建 page（ctx 内 session 仍有效），不动 ctx。
        void this.page.close().catch(() => {});
        this.page = null;
        this.failCount = 0;
      }
      return 'unknown';
    }
  }

  /**
   * Step 4 ①：登录后回写常驻生命周期。
   * storageState 不可对已有 context 热注入，必须丢弃旧 ctx+page、用磁盘新 storageState 重建 ctx。
   * 触发：RuntimeCore.login 保存完成后经 server 调此（见 RuntimeHttpServer /login handler）。
   * 闪烁：常驻 browser headed 时该 provider 窗口会关+开一次（有界、单次，与登录窗关闭重合）。
   */
  async reloadContext(): Promise<void> {
    if (this.page) {
      void this.page.close().catch(() => {});
      this.page = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.failCount = 0;
    await this.ensureContext(); // 立即建好，下一轮 checkOnce 直接 goto，状态尽快翻 online
  }

  /** 启动周期探测，状态变化时回调 */
  start(onChange: (status: SessionStatus) => void): void {
    const tick = async (): Promise<void> => {
      const s = await this.checkOnce();
      if (s !== this.last) {
        this.last = s;
        onChange(s);
      }
    };
    void tick();
    this.timer = setInterval(() => void tick(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // 关闭常驻 page + 其 ctx（ctx 由本 watcher 自行 newContext，关闭安全，
    // 顺手堵掉旧实现从不关 ctx 的泄漏；browser 整体关闭会连带回收，但显式关更干净）。
    if (this.page) {
      void this.page.close().catch(() => {});
      this.page = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
