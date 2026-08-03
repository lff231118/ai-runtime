import type { Page } from 'playwright';
import TurndownService from 'turndown';

export interface ExtractOptions {
  /** 复制按钮选择器（优先读剪贴板） */
  copyButtonSelector?: string;
  /** 回复容器选择器（DOM fallback 提取对象）；为空则跳过 DOM 兜底，仅依赖剪贴板主路径 */
  responseContainerSelector?: string;
  /** DOM 兜底等待容器出现的超时，默认 15000ms */
  timeoutMs?: number;
}

/**
 * Response Extractor（输出层）：统一提取 Markdown 回复。
 * 主：复制按钮 + 剪贴板（复用 Provider 自己的 Markdown 序列化）
 * fallback：DOM 选择器 + turndown
 */
export class ResponseExtractor {
  private turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  });

  private dbg(msg: string): void {
    if (process.env.AIRUNTIME_DEBUG === '1') console.log(`[airuntime:extract] ${msg}`);
  }

  async extract(page: Page, opts: ExtractOptions): Promise<string> {
    // —— 主路径：复制按钮 + 剪贴板 ——
    if (opts.copyButtonSelector) {
      try {
        // 很多站点（Gemini / ChatGPT / Claude）的回复操作栏是 hover 才渲染/显形的，
        // 先把鼠标移到最后一条回复上，再去找复制按钮，否则必然「不可见」。
        if (opts.responseContainerSelector) {
          await page
            .locator(opts.responseContainerSelector)
            .last()
            .hover({ timeout: 3000 })
            .catch(() => {});
          await page.waitForTimeout(300);
        }
        const btn = page.locator(opts.copyButtonSelector).last();
        if ((await btn.count()) > 0 && (await btn.isVisible({ timeout: 2000 }))) {
          await btn.click();
          // 点击到剪贴板写入之间有异步间隙，给一点时间再读
          await page.waitForTimeout(300);
          const clip = await page.evaluate(() => navigator.clipboard.readText());
          if (clip && clip.trim().length > 0) {
            this.dbg(`剪贴板主路径命中，长度=${clip.trim().length}`);
            return clip.trim();
          }
          this.dbg('剪贴板为空，转 DOM 兜底');
        } else {
          this.dbg(`复制按钮不可见（${opts.copyButtonSelector}），转 DOM 兜底`);
        }
      } catch (e) {
        this.dbg(`剪贴板主路径失败（${String(e).slice(0, 80)}），转 DOM 兜底`);
      }
    }

    // —— fallback：DOM + turndown（仅当配置了容器选择器时）——
    if (opts.responseContainerSelector) {
      const loc = page.locator(opts.responseContainerSelector).last();
      try {
        await loc.waitFor({ state: 'attached', timeout: opts.timeoutMs ?? 15000 });
      } catch {
        throw new Error(
          `extract: 未找到回复容器（${opts.responseContainerSelector}）。` +
            `请确认消息已成功发出、且该 Provider 的容器选择器仍然有效。`,
        );
      }
      const html = await loc.innerHTML();
      const md = this.turndown.turndown(html).trim();
      this.dbg(`DOM 兜底提取成功，长度=${md.length}`);
      return md;
    }
    return '';
  }
}
