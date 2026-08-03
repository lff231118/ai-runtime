import type { BrowserContext, Page } from 'playwright';
import { sessionPath } from '../browser/BrowserManager.js';
import * as fs from 'node:fs';

/**
 * Session Manager：维护登录状态（storageState 持久化）。
 * Conversation 不保留，Session 保留。
 * 与 Execution Engine 解耦，在线状态探测使用独立 page 实例。
 */
export class SessionManager {
  /** 是否已存在该 Provider 的持久化 Session */
  static exists(provider: string): boolean {
    return fs.existsSync(sessionPath(provider));
  }

  /** 返回 storageState 路径（供 BrowserManager.newContext 加载） */
  static loadPath(provider: string): string {
    return sessionPath(provider);
  }

  /** 保存当前上下文的登录态到磁盘 */
  static async save(context: BrowserContext, provider: string): Promise<void> {
    await context.storageState({ path: sessionPath(provider) });
  }

  /**
   * 在线状态探测：判断当前页面是否跳转到登录页。
   * 应传入独立的、轻量级打开的探测 page（不发 prompt）。
   */
  static isOnline(page: Page, loginUrlFragment: string): boolean {
    return !page.url().includes(loginUrlFragment);
  }
}
