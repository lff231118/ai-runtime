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
      adapter.beginNetworkCapture?.(ctx); // Step 2：sendPrompt 之前挂网络监听
      await adapter.sendPrompt(page, prompt); // 内部判断 input/textarea vs contenteditable
      await adapter.waitForResponse(page); // 三信号 A/B/C 共识判断
      const result = await adapter.captureAnswer?.(page, ctx); // Step 2：双轨提取（网络 + 选择器兜底）
      return result ? result.text : await adapter.extractResponse(page);
    } finally {
      // 无论 sendPrompt / waitForResponse 是否抛异常，都要摘掉网络监听，
      // 否则泄漏的 listener 会在下一次 execute 重复匹配并二次调用 response.text()。
      adapter.disposeNetworkCapture?.();
      await page.close();
    }
  }
}
