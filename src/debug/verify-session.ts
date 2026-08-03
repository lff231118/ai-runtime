/**
 * verify-session.ts — 校验某 Provider 的已存登录态是否真能登录，并定位
 * checkSessionValid 误报（"手动确认时未检测到已登录特征"）的根因。
 *
 * 用法（需在带显示器的机器上、且已用 `airuntime login` 存过 storageState）：
 *   node_modules\.bin\tsx.cmd src\debug\verify-session.ts deepseek
 *   node_modules\.bin\tsx.cmd src\debug\verify-session.ts gemini
 *
 * 输出：
 *   1) checkSessionValid 的判定结果（true=能登录 / false=误报）
 *   2) debugSessionState（URL / 输入框可见性 / 登录按钮布尔）
 *   3) 所有命中登录正则的「可见 a/button」清单——正是导致误报的元凶元素
 *
 * 注：代理走环境变量 AIRUNTIME_PROXY（与 login 命令一致）。
 */
import * as fs from 'node:fs';
import { BrowserManager, sessionPath } from '../browser/BrowserManager.js';
import { QwenAdapter } from '../providers/qwen.js';
import { DeepSeekAdapter } from '../providers/deepseek.js';
import { ClaudeAdapter } from '../providers/claude.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';
import { GeminiAdapter } from '../providers/gemini.js';
import type { ProviderAdapter } from '../providers/base.js';

const ADAPTERS: Record<string, new () => ProviderAdapter> = {
  qwen: QwenAdapter,
  deepseek: DeepSeekAdapter,
  claude: ClaudeAdapter,
  chatgpt: ChatGptAdapter,
  gemini: GeminiAdapter,
};

async function main(): Promise<void> {
  const provider = process.argv[2] || 'deepseek';
  const AdapterCls = ADAPTERS[provider];
  if (!AdapterCls) {
    console.error(`[verify] 未知 provider: ${provider}（可选 qwen/deepseek/claude/chatgpt/gemini）`);
    process.exit(2);
  }
  const sp = sessionPath(provider);
  if (!fs.existsSync(sp)) {
    console.error(`[verify] 找不到 storageState: ${sp}（请先 login）`);
    process.exit(2);
  }

  const bm = new BrowserManager();
  await bm.launch({ headless: false, stealth: true });
  const ctx = await bm.newContext(sp);
  const page = await ctx.newPage();
  const adapter = new AdapterCls();

  console.log(`[verify] 加载 storageState 并打开 ${adapter.config.homeUrl} ...`);
  try {
    await page.goto(adapter.config.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (e) {
    console.log(`[verify] goto 报错（继续）: ${(e as Error).message}`);
  }
  // 等水合 / 重定向稳定
  await page.waitForTimeout(6000);

  const valid = await adapter.checkSessionValid(page).catch(() => null);
  const snap = adapter.debugSessionState
    ? await adapter.debugSessionState(page).catch(() => '(debugSessionState err)')
    : '(adapter 未实现 debugSessionState)';

  // 复刻修复后的 hasVisibleLoginButton 主导性判断，列出「会被判为登录按钮」的可见 a/button。
  // 修复后：<a> 必须是（几乎）纯登录短语（登录词在开头、去除后剩余极短），文档链接不再命中。
  const offenders = await page
    .evaluate(() => {
      const LOGIN_KW =
        /(登录|登入|log\s?in|sign\s?in|注册|sign\s?up|continue with (?:google|email|sso|apple|microsoft))/i;
      const reTid = /login|signin|sign-in|signup|sign-up/i;
      const out: Array<{ tag: string; text: string; aria: string; tid: string; cls: string }> = [];
      for (const el of Array.from(document.querySelectorAll('a,button'))) {
        const vis = (el as HTMLElement).offsetParent !== null;
        if (!vis) continue;
        const text = (el.textContent || '').trim();
        const aria = (el.getAttribute('aria-label') || '').trim();
        const tid = el.getAttribute('data-testid') || '';
        const cls = (typeof el.className === 'string' ? el.className : '').slice(0, 60);
        const hay = `${text} ${aria}`;
        let isLogin = false;
        if (reTid.test(tid)) {
          isLogin = true;
        } else if (el.tagName.toLowerCase() === 'a') {
          const m = hay.match(
            /(登录|登入|log\s?in|sign\s?in|注册|sign\s?up|continue with (?:google|email|sso|apple|microsoft))/i,
          );
          if (m && m.index !== undefined) {
            const kw = m[0];
            const rest = (hay.slice(0, m.index) + hay.slice(m.index + kw.length)).trim();
            isLogin = m.index <= 2 && (rest.length === 0 || (rest.length <= 12 && hay.length <= 18));
          }
        } else {
          isLogin = LOGIN_KW.test(hay);
        }
        if (isLogin) out.push({ tag: el.tagName, text: text.slice(0, 40), aria, tid, cls });
      }
      return out;
    })
    .catch((e) => `(evaluate err: ${(e as Error).message})`);

  console.log('\n========== VERDICT ==========');
  console.log(`checkSessionValid => ${valid}  (true=能登录 / false=误报)`);
  console.log('--- debugSessionState ---');
  console.log(snap);
  console.log('--- 可见且命中登录正则的元凶元素 ---');
  console.log(JSON.stringify(offenders, null, 2));

  await bm.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
