import type { BrowserContext } from 'playwright';
import type { ProviderAdapter } from '../providers/base.js';

/**
 * Execution Engine：执行浏览器自动化。
 * 默认无状态 —— 每次调用创建新 page、用完即关。
 */
export class ExecutionEngine {
  async execute(
    ctx: BrowserContext,
    adapter: ProviderAdapter,
    prompt: string,
  ): Promise<string> {
    const page = await ctx.newPage();
    try {
      await adapter.openNewChat(page);
      await adapter.sendPrompt(page, prompt); // 内部判断 input/textarea vs contenteditable
      await adapter.waitForResponse(page); // 三信号 A/B/C 共识判断
      return await adapter.extractResponse(page); // 复制按钮优先，DOM fallback
    } finally {
      await page.close();
    }
  }
}
