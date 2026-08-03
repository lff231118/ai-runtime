/**
 * claude 专属：在 headed 模式下用 Playwright 引擎实测回复容器选择器。
 * 背景：
 *  - claude 在 headless 下会被降级（无 article/复制按钮/AI 回复），必须 headed。
 *  - claude 的 AI 消息行 class 是 Tailwind 命名组 `group/message-row`（含 `/`），
 *    浏览器原生 querySelector 容错能匹配，但 Playwright CSS 引擎解析 `/` 失败。
 * 本脚本在 headed 下真实发一条消息，再分别用 page.locator（=runtime 实际用的引擎）
 * 测试若干候选，输出每个候选的 count 与「最后一条」文本前 60 字，挑出能稳定命中
 * AI 回复正文、且 Playwright 友好的选择器。
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserManager } from '../browser/BrowserManager.js';
import { SessionManager } from '../session/SessionManager.js';
import { ClaudeAdapter } from '../providers/claude.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPT = '用一句话介绍北京';

/** Playwright 引擎测一个选择器：count + 最后一条文本前 60 字 */
async function probe(page: import('playwright').Page, sel: string): Promise<string> {
  try {
    const loc = page.locator(sel);
    const n = await loc.count();
    if (n === 0) return `${sel} => count=0`;
    const txt = (await loc.last().textContent())?.trim().slice(0, 60) ?? '';
    return `${sel} => count=${n} | last="${txt}"`;
  } catch (e) {
    return `${sel} => ERR ${String(e).split('\n')[0].slice(0, 80)}`;
  }
}

async function main(): Promise<void> {
  if (!SessionManager.exists('claude')) {
    console.log('[verify] 未找到 claude 登录态');
    process.exit(1);
  }
  const adapter = new ClaudeAdapter();
  const cfg = adapter.config;
  const mgr = new BrowserManager();
  await mgr.launch({ headless: false, stealth: true });
  const ctx = await mgr.newContext(SessionManager.loadPath('claude'));
  const page = await ctx.newPage();

  await page.goto(cfg.newChatUrl ?? cfg.homeUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(cfg.readyDelayMs ?? 2000);

  const sel = 'div[contenteditable="true"]';
  await page.fill(sel, PROMPT).catch(() => {});
  await page.keyboard.press('Enter').catch(() => {});
  await page.waitForTimeout(8000);

  console.log('--- Playwright locator 实测候选容器选择器 ---');
  const candidates = [
    'div.group.group\\/message-row',
    'div:has([data-testid="action-bar-copy"])',
    '[data-testid="action-bar-copy"]',
  ];
  for (const c of candidates) console.log(await probe(page, c));

  // 额外：用 evaluate 打印最后一条 AI 回复正文的完整外层 class 链，人工挑稳定 token
  const chain = await page.evaluate((t) => {
    const blocks = Array.from(document.querySelectorAll('[class]'))
      .filter((e) => {
        const txt = (e.textContent || '').trim();
        return txt.length > 20 && txt.length < 3000 && !txt.includes(t) && e.children.length <= 10;
      })
      .sort((a, b) => (b.textContent || '').length - (a.textContent || '').length);
    const el = blocks[0] as HTMLElement | undefined;
    if (!el) return ['<no AI block found>'];
    const out: string[] = [];
    let cur: Element | null = el;
    for (let i = 0; i < 8 && cur; i++) {
      const cls = (typeof cur.className === 'string' ? cur.className : '').toString();
      // 只保留不含 / 的稳定 token，方便人工挑
      const tokens = cls.split(/\s+/).filter((s) => !s.includes('/') && !s.includes('[') && s.length > 2);
      out.push(`${cur.tagName.toLowerCase()}.${tokens.join('.')}`.slice(0, 90));
      cur = cur.parentElement;
    }
    return out;
  }, PROMPT);
  console.log('--- 最后一条 AI 回复正文的外层 class 链（已过滤 / 与 []）---');
  console.log(JSON.stringify(chain, null, 2));

  await mgr.close();
}

main().catch((e) => {
  console.error('[verify] error:', e);
  process.exit(1);
});
