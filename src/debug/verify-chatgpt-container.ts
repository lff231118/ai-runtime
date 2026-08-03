/**
 * chatgpt 专属：定位稳定且 Playwright 友好的回复容器选择器。
 * 背景：inspect 通用扫描把页面内联脚本片段 `(function iTe...` 误当成「大文本块」，没定位到真正的 AI 回复正文。
 * 本脚本在 headed 下真实发一条消息，专门解析：
 *   - 复制按钮 [data-testid="copy-turn-action-button"] 的祖先链（找稳定、无 / [ : 的 token）
 *   - [role="article"] / [data-message-author-role="assistant"] / [data-testid^="conversation-turn"] 的可用性
 *   - div.markdown.prose 的 count 与最后一条文本（确认是正常 AI 回复，而非脚本）
 */
import { BrowserManager } from '../browser/BrowserManager.js';
import { SessionManager } from '../session/SessionManager.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';

const PROMPT = '用一句话介绍北京';

async function main(): Promise<void> {
  if (!SessionManager.exists('chatgpt')) {
    console.log('[verify] 未找到 chatgpt 登录态');
    process.exit(1);
  }
  const adapter = new ChatGptAdapter();
  const cfg = adapter.config;
  const mgr = new BrowserManager();
  await mgr.launch({ headless: false, stealth: true });
  const ctx = await mgr.newContext(SessionManager.loadPath('chatgpt'));
  const page = await ctx.newPage();

  let ok = false;
  for (let i = 1; i <= 3 && !ok; i++) {
    try {
      await page.goto(cfg.newChatUrl ?? cfg.homeUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      ok = true;
    } catch (e) {
      console.log(`[verify] 首跳失败（第 ${i}/3 次）：${String(e).split('\n')[0].slice(0, 80)}`);
      if (i < 3) await page.waitForTimeout(2000 * i);
    }
  }
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(cfg.readyDelayMs ?? 2000);

  const sel = 'div[contenteditable="true"][role="textbox"]';
  await page.fill(sel, PROMPT).catch(() => {});
  await page.click('[data-testid="send-button"]', { timeout: 3000 }).catch(() => page.keyboard.press('Enter'));
  await page.waitForTimeout(8000);

  const diag = await page.evaluate((t) => {
    const out: Record<string, unknown> = {};
    out.articleCount = document.querySelectorAll('[role="article"]').length;
    const copies = Array.from(document.querySelectorAll('[data-testid="copy-turn-action-button"]'));
    out.copyCount = copies.length;
    const lastCopy = copies[copies.length - 1] as HTMLElement | undefined;
    const stable = (el: Element | undefined, depth = 9): string[] => {
      const r: string[] = [];
      let cur: Element | null = el || null;
      for (let i = 0; i < depth && cur; i++) {
        const cls = (typeof cur.className === 'string' ? cur.className : '').toString();
        const tokens = cls
          .split(/\s+/)
          .filter((s) => !s.includes('/') && !s.includes('[') && !s.includes(':') && s.length > 2);
        const parts: string[] = [];
        const ti = cur.getAttribute('data-testid');
        if (ti) parts.push(`[data-testid="${ti}"]`);
        const ar = cur.getAttribute('data-message-author-role');
        if (ar) parts.push(`[data-message-author-role="${ar}"]`);
        if (tokens.length) parts.push(`.${tokens.join('.')}`);
        r.push(`${cur.tagName.toLowerCase()}${parts.join('')}`.slice(0, 95));
        cur = cur.parentElement;
      }
      return r;
    };
    out.lastCopyAncestors = stable(lastCopy);
    out.cnt_markdownProse = document.querySelectorAll('div.markdown.prose').length;
    out.cnt_authorAssistant = document.querySelectorAll('[data-message-author-role="assistant"]').length;
    out.cnt_turn = document.querySelectorAll('[data-testid^="conversation-turn"]').length;
    const md = Array.from(document.querySelectorAll('div.markdown.prose'));
    out.aiReplyText = (md[md.length - 1]?.textContent || '').trim().slice(0, 140);
    const ps = Array.from(document.querySelectorAll('p'))
      .map((p) => (p.textContent || '').trim())
      .filter((x) => x.length > 20 && !x.includes(t));
    out.lastParagraph = ps[ps.length - 1]?.slice(0, 140) || '';
    return out;
  }, PROMPT);

  console.log(JSON.stringify(diag, null, 2));
  await mgr.close();
}

main().catch((e) => {
  console.error('[verify] error:', e);
  process.exit(1);
});
