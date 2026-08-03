import type { BrowserContext, Page } from 'playwright';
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

  constructor(
    private ctx: BrowserContext,
    private adapter: ProviderAdapter,
    private intervalMs = 60000,
  ) {}

  /** 单次探测：打开首页，判断当前是否仍在线（未跳登录页） */
  async checkOnce(): Promise<SessionStatus> {
    const page: Page = await this.ctx.newPage();
    try {
      await page.goto(this.adapter.config.homeUrl, { waitUntil: 'domcontentloaded' });
      const online = await this.adapter.checkSessionValid(page);
      return online ? 'online' : 'offline';
    } catch {
      return 'unknown';
    } finally {
      await page.close().catch(() => {});
    }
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
  }
}
