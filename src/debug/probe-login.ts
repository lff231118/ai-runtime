/**
 * 一次性探针：查看某 Provider **未登录**落地页的真实结构。
 * 用于修正 checkSessionValid 的假阳性（未登录页也有 contenteditable / 登录按钮识别不到）。
 *
 * 用法：npx tsx src/debug/probe-login.ts --provider claude
 */
import { BrowserManager } from '../browser/BrowserManager.js';
import { SessionManager } from '../session/SessionManager.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';
import { ClaudeAdapter } from '../providers/claude.js';
import { GeminiAdapter } from '../providers/gemini.js';
import { DeepSeekAdapter } from '../providers/deepseek.js';
import { QwenAdapter } from '../providers/qwen.js';
import type { ProviderAdapter } from '../providers/base.js';

function argOf(flag: string, dflt = ''): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

const ADAPTERS: Record<string, () => ProviderAdapter> = {
  chatgpt: () => new ChatGptAdapter(),
  claude: () => new ClaudeAdapter(),
  gemini: () => new GeminiAdapter(),
  deepseek: () => new DeepSeekAdapter(),
  qwen: () => new QwenAdapter(),
};

async function main(): Promise<void> {
  const name = argOf('--provider', 'claude');
  const make = ADAPTERS[name];
  if (!make) throw new Error(`未知 provider: ${name}`);
  const adapter = make();

  const mgr = new BrowserManager();
  await mgr.launch({ headless: false, stealth: true });
  // 默认不加载 storageState（模拟「未登录」首次访问）；
  // 加 --session 则载入已保存登录态，用于反向验证「已登录不该被误判为未登录」
  const useSession = process.argv.includes('--session');
  const ctx = await mgr.newContext(
    useSession && SessionManager.exists(name) ? SessionManager.loadPath(name) : undefined,
  );
  console.log(`[probe] session=${useSession ? 'ON' : 'OFF'}`);
  const page = await ctx.newPage();

  await adapter.gotoLogin(page);
  await page.waitForTimeout(15000);

  // 直接测量 checkSessionValid 实际依赖的判据，看假阳性出在哪一环
  const sel = adapter.config.inputSelector;
  const cnt = await page.locator(sel).count().catch(() => -1);
  const vis = await page.locator(sel).first().isVisible({ timeout: 800 }).catch(() => false);
  console.log(`[probe] inputSelector=${sel} count=${cnt} visible=${vis}`);
  console.log(`[probe] checkSessionValid() => ${await adapter.checkSessionValid(page)}`);
  console.log(`[probe] frames: ${page.frames().map((f) => f.url().slice(0, 70)).join(' | ')}`);

  const dump = await page.evaluate(() => {
    const brief = (el: Element): string => {
      const cls = (typeof el.className === 'string' ? el.className : '').trim().slice(0, 50);
      return `${el.tagName.toLowerCase()}${cls ? '.' + cls.split(/\s+/).join('.') : ''}`;
    };
    const visible = (el: Element): boolean => {
      const r = (el as HTMLElement).getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (el as HTMLElement).offsetParent !== null;
    };

    // 所有可编辑元素
    const editables = Array.from(document.querySelectorAll('[contenteditable],textarea,input')).map(
      (e) =>
        `${brief(e)} ce="${e.getAttribute('contenteditable') || ''}" type="${e.getAttribute('type') || ''}" ph="${e.getAttribute('placeholder') || ''}" visible=${visible(e)}`,
    );

    // 所有 a/button 的文本（用来看「登录」按钮到底长什么样）
    const clickables = Array.from(document.querySelectorAll('a,button'))
      .filter((e) => visible(e))
      .map((e) => {
        const t = (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        const aria = e.getAttribute('aria-label') || '';
        const tid = e.getAttribute('data-testid') || '';
        return `${brief(e)} text="${t}" aria="${aria}" tid="${tid}"`;
      })
      .slice(0, 30);

    return {
      url: location.href,
      title: document.title,
      bodyText: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 300),
      editables,
      clickables,
    };
  });

  console.log(`[probe] URL: ${dump.url}`);
  console.log(`[probe] Title: ${dump.title}`);
  console.log(`[probe] BodyText(300): ${dump.bodyText}`);
  console.log('[probe] 可编辑元素:\n' + JSON.stringify(dump.editables, null, 2));
  console.log('[probe] 可见 a/button:\n' + JSON.stringify(dump.clickables, null, 2));

  await page.screenshot({ path: `data/probe-login-${name}.png`, fullPage: false }).catch(() => {});
  console.log(`[probe] 已截图: data/probe-login-${name}.png`);

  await mgr.close();
}

main().catch((e) => {
  console.error('[probe] error:', e);
  process.exit(1);
});
