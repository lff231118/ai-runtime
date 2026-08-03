/**
 * 通用 Provider DOM 侦察脚本（本地调试用，不进生产链路）。
 *
 * 用途：对任意 Provider 真实发一条消息，把「输入框 / 发送按钮 / 停止按钮 / 复制按钮 / 回复容器」
 *       的真实选择器打印出来，用于精确回填 src/providers/<name>.ts。
 *
 * 用法：
 *   npx tsx src/debug/inspect.ts --provider deepseek
 *   npx tsx src/debug/inspect.ts --provider gemini --prompt "用一句话介绍上海"
 *
 * 设计要点（qwen 实跑验证过的经验）：
 *   - 不调用 adapter.openNewChat()：未回填选择器的 Provider 会被 assertVerified() 拦下，
 *     而侦察脚本的存在意义正是「还没有可信选择器」的阶段。
 *   - 输入框自动发现：config 候选 + 通用兜底，取第一个可见者，并据 tagName 自动判定写入方式。
 *   - 写入三级兜底（fill → keyboard.insertText → 原生 setter + input 事件），每级回读校验。
 *   - 判定发送成功的依据是「提示词出现在会话区叶子节点」，而不是「点击没抛错」——
 *     发送按钮常是 <div>，禁用态点击也永远"成功"。
 *   - 依赖 BrowserManager 注入的 __name shim（修复 tsx/esbuild 在 page.evaluate 里的崩溃）。
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserManager } from '../browser/BrowserManager.js';
import { SessionManager } from '../session/SessionManager.js';
import { BaseWebChatAdapter } from '../providers/BaseWebChatAdapter.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';
import { ClaudeAdapter } from '../providers/claude.js';
import { GeminiAdapter } from '../providers/gemini.js';
import { DeepSeekAdapter } from '../providers/deepseek.js';
import { QwenAdapter } from '../providers/qwen.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ADAPTERS: Record<string, () => BaseWebChatAdapter> = {
  chatgpt: () => new ChatGptAdapter(),
  claude: () => new ClaudeAdapter(),
  gemini: () => new GeminiAdapter(),
  deepseek: () => new DeepSeekAdapter(),
  qwen: () => new QwenAdapter(),
};

/** 与页面主体无关的噪音区（输入区/侧边栏/浮层），扫描时一律排除 */
const NOISE =
  '.message-input-container, .sidebar-new-list-content, .folder-content, aside, nav, .ant-tooltip, .ant-dropdown, .ant-message, [class*="sidebar"], [class*="toolbar"]';

/** 通用输入框兜底候选（config 未命中时逐个尝试） */
const GENERIC_INPUTS = [
  'div[contenteditable="true"]',
  'div[contenteditable="plaintext-only"]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  'textarea',
  'input[type="text"]',
];

function arg(flag: string, fallback = ''): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main(): Promise<void> {
  const provider = arg('--provider');
  const PROMPT = arg('--prompt', '用一句话介绍北京');

  if (!provider || !ADAPTERS[provider]) {
    console.log(`[inspect] 用法: npx tsx src/debug/inspect.ts --provider <${Object.keys(ADAPTERS).join('|')}> [--prompt "..."]`);
    process.exit(1);
  }
  if (!SessionManager.exists(provider)) {
    console.log(`[inspect] 未找到 ${provider} 登录态，请先执行：npx tsx src/cli/index.ts login --provider ${provider}`);
    process.exit(1);
  }

  const SHOT = path.resolve(__dirname, `../../data/inspect-${provider}.png`);
  const adapter = ADAPTERS[provider]();
  const cfg = adapter.config;

  const mgr = new BrowserManager();
  await mgr.launch({ headless: false, stealth: true });
  const ctx = await mgr.newContext(SessionManager.loadPath(provider));
  const page = await ctx.newPage();

  // ===== 第 0 步：进入会话页并等待水合（不走 adapter.openNewChat，避免 assertVerified 拦截）=====
  const target = cfg.newChatUrl ?? cfg.homeUrl;
  // 与运行时一致：首跳常遇 ERR_CONNECTION_CLOSED（代理瞬断），重试 3 次退避。
  let navOk = false;
  for (let i = 1; i <= 3 && !navOk; i++) {
    try {
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 });
      navOk = true;
    } catch (e) {
      console.log(`[inspect] 首跳失败（第 ${i}/3 次）：${String(e).split('\n')[0].slice(0, 80)}，${2000 * i}ms 后重试`);
      if (i < 3) await page.waitForTimeout(2000 * i);
    }
  }
  if (!navOk) {
    console.log('[inspect] ❌ 三次导航均失败，请检查网络/代理');
    await mgr.close();
    process.exit(1);
  }
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(cfg.readyDelayMs ?? 2000);
  console.log(`[inspect] 页面: ${page.url()}`);

  // ===== 第 1 步：自动发现输入框 =====
  const candidates = [
    ...(cfg.inputSelectorCandidates ?? []),
    cfg.inputSelector,
    ...GENERIC_INPUTS,
  ].filter((s, i, a) => !!s && a.indexOf(s) === i);

  let sel = '';
  for (const c of candidates) {
    const loc = page.locator(c).first();
    const ok = await loc.isVisible({ timeout: 800 }).catch(() => false);
    const cnt = await page.locator(c).count().catch(() => 0);
    console.log(`[inspect] 输入框候选 ${c} => count=${cnt} visible=${ok}`);
    if (ok && !sel) sel = c;
  }
  if (!sel) {
    console.log('[inspect] ❌ 没有找到可见输入框，请检查登录态或页面结构');
    await page.screenshot({ path: SHOT }).catch(() => {});
    await mgr.close();
    process.exit(1);
  }

  const meta = await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return { tag: 'NONE', cls: '', ce: '' };
    return {
      tag: el.tagName.toLowerCase(),
      cls: typeof el.className === 'string' ? el.className : '',
      ce: el.getAttribute('contenteditable') || '',
    };
  }, sel);
  const isTextarea = meta.tag === 'textarea' || meta.tag === 'input';
  console.log(
    `[inspect] ✅ 命中输入框: ${sel} → <${meta.tag} class="${meta.cls}" contenteditable="${meta.ce}"> ` +
      `建议 inputType='${isTextarea ? 'textarea' : 'contenteditable'}'`,
  );

  // ===== 第 2 步：写入文本，三级兜底逐级回读校验 =====
  const readVal = async (): Promise<string> =>
    page.evaluate((s) => {
      const el = document.querySelector(s) as HTMLTextAreaElement | HTMLElement | null;
      if (!el) return '<NO ELEMENT>';
      return 'value' in el ? String((el as HTMLTextAreaElement).value) : (el.textContent || '');
    }, sel);

  const written = (): Promise<boolean> => readVal().then((v) => v.includes(PROMPT.slice(0, 4)));

  await page.fill(sel, PROMPT).catch((e) => console.log('[inspect] fill 抛错:', String(e).slice(0, 100)));
  console.log(`[inspect] ① fill 后 value="${await readVal()}"`);

  if (!(await written())) {
    await page.click(sel).catch(() => {});
    await page.keyboard.insertText(PROMPT).catch((e) => console.log('[inspect] insertText 抛错:', String(e).slice(0, 100)));
    console.log(`[inspect] ② insertText 后 value="${await readVal()}"`);
  }
  if (!(await written())) {
    await page.evaluate(
      ({ s, t }) => {
        const el = document.querySelector(s) as HTMLTextAreaElement | HTMLElement | null;
        if (!el) return;
        if ('value' in el) {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, t);
        } else {
          el.textContent = t;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
      },
      { s: sel, t: PROMPT },
    );
    console.log(`[inspect] ③ 原生 setter 后 value="${await readVal()}"`);
  }

  // ===== 第 3 步：发现并点击发送按钮 =====
  let sendBtn = cfg.sendButtonSelector ?? '';
  if (!sendBtn) {
    const found = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('button,[role="button"],[aria-label],[class*="send"],[data-testid]'));
      const hit = els.find((e) => {
        const sig =
          (e.getAttribute('aria-label') || '') +
          (e.getAttribute('data-testid') || '') +
          (typeof e.className === 'string' ? e.className : '');
        return /send|发送|submit/i.test(sig);
      });
      if (!hit) return '';
      const cls = typeof hit.className === 'string' ? hit.className.trim().split(/\s+/).join('.') : '';
      const tid = hit.getAttribute('data-testid');
      if (tid) return `[data-testid="${tid}"]`;
      return cls ? `${hit.tagName.toLowerCase()}.${cls}` : hit.tagName.toLowerCase();
    });
    sendBtn = found;
    console.log(`[inspect] 自动发现发送按钮: ${sendBtn || 'NONE（将用 Enter）'}`);
  }

  const clicked = sendBtn
    ? await page.click(sendBtn, { timeout: 3000 }).then(() => true).catch(() => false)
    : false;
  console.log(`[inspect] 发送按钮点击${clicked ? '成功' : '失败/未配置 → 改用 Enter'}`);
  if (!clicked) await page.keyboard.press('Enter').catch(() => {});

  await page.waitForTimeout(1500);
  console.log(`[inspect] 发送后输入框 value="${await readVal()}"（已清空=发送成功的旁证）`);

  // 一锤定音：提示词是否真的进了会话区（排除输入框自身）
  const echoed = await page.evaluate((t) => {
    const els = Array.from(document.querySelectorAll('div,p,span,section,article'));
    const hit = els.find(
      (e) => e.children.length === 0 && !e.closest('textarea,input,[contenteditable]') && (e.textContent || '').includes(t),
    );
    if (!hit) return 'NO —— 消息未进入会话区！';
    let chain = '';
    let cur: Element | null = hit;
    for (let i = 0; i < 4 && cur; i++) {
      chain += `${cur.tagName.toLowerCase()}.${(typeof cur.className === 'string' ? cur.className : '').slice(0, 40)} > `;
      cur = cur.parentElement;
    }
    return 'YES: ' + chain;
  }, PROMPT);
  console.log(`[inspect] 提示词在会话区: ${echoed}`);

  // ===== 第 4 步：轮询扫描停止/复制按钮与消息区文本块 =====
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(2000);
    const snap = await page.evaluate(
      ({ t, noise }) => {
        const inNoise = (e: Element) => !!e.closest(noise);
        const sig = (e: Element) =>
          (e.getAttribute('aria-label') || '') +
          (e.getAttribute('data-testid') || '') +
          (typeof e.className === 'string' ? e.className : '');
        const fmt = (e: Element) =>
          `${e.tagName.toLowerCase()}.${(typeof e.className === 'string' ? e.className : '').slice(0, 40)} aria="${e.getAttribute('aria-label') || ''}" tid="${e.getAttribute('data-testid') || ''}"`;
        const all = Array.from(document.querySelectorAll('button,[role="button"],[aria-label],[data-testid],[class*="stop"],[class*="copy"]'));
        const stops = all.filter((e) => !inNoise(e) && /停止|stop|pause|暂停/i.test(sig(e))).map(fmt);
        const copies = all.filter((e) => !inNoise(e) && /复制|copy/i.test(sig(e))).map(fmt);
        const blocks = Array.from(document.querySelectorAll('[class]'))
          .filter((e) => !inNoise(e))
          .filter((e) => {
            const len = (e.textContent || '').trim().length;
            return len > 10 && len < 3000 && e.children.length <= 8;
          })
          .map((e) => {
            const txt = (e.textContent || '').trim();
            return `${e.tagName.toLowerCase()}.${(typeof e.className === 'string' ? e.className : '').split(' ').join('.').slice(0, 55)} len=${txt.length}${txt.includes(t) ? ' [含提示词]' : ''} "${txt.slice(0, 24)}"`;
          });
        return { stops: stops.slice(0, 5), copies: copies.slice(0, 6), blocks: blocks.slice(-6) };
      },
      { t: PROMPT, noise: NOISE },
    );
    console.log(`[inspect] @${new Date().toLocaleTimeString()} stops=${JSON.stringify(snap.stops)}`);
    console.log(`[inspect]   copies=${JSON.stringify(snap.copies)}`);
    console.log(`[inspect]   blocks=${JSON.stringify(snap.blocks)}`);
    if (snap.copies.length > 0 && i > 2) break;
  }

  // ===== 第 5 步：最终分析——回复容器候选 + 复制按钮及其限定父级 =====
  // 先 hover 会话区最后一段正文：Gemini / ChatGPT / Claude 的回复操作栏都是 hover 才渲染或显形的，
  // 不 hover 直接扫描必然扫不到复制按钮（Gemini 实测踩过这个坑）。
  await page
    .evaluate((noise) => {
      const cands = Array.from(document.querySelectorAll('p,div'))
        .filter((e) => !e.closest(noise) && (e.textContent || '').trim().length > 20)
        .slice(-1);
      cands[0]?.scrollIntoView({ block: 'center' });
      return cands.length;
    }, NOISE)
    .catch(() => 0);
  await page.mouse.move(640, 450);
  await page.waitForTimeout(800);

  const top = await page.evaluate(
    ({ t, noise }) => {
      const inNoise = (e: Element) => !!e.closest(noise);
      const big = Array.from(document.querySelectorAll('[class]'))
        .filter((e) => !inNoise(e))
        .filter((e) => {
          const txt = (e.textContent || '').trim();
          return txt.length > 15 && txt.length < 3000 && !txt.includes(t) && e.children.length <= 10;
        })
        .sort((a, b) => (b.textContent || '').length - (a.textContent || '').length)
        .slice(0, 6)
        .map((e) => ({
          selector: `${e.tagName.toLowerCase()}.${(typeof e.className === 'string' ? e.className : '').split(' ').join('.')}`.slice(0, 80),
          text: (e.textContent || '').trim().slice(0, 60),
        }));
      const copies = Array.from(document.querySelectorAll('button,[role="button"],[aria-label],[data-testid],[class*="copy"]'))
        .filter((e) =>
          /复制|copy/i.test(
            (e.getAttribute('aria-label') || '') + (e.getAttribute('data-testid') || '') + (typeof e.className === 'string' ? e.className : ''),
          ),
        )
        .slice(0, 6)
        .map((e) => {
          const anc = e.closest('[class*="message"],[class*="response"],[class*="content"],[class*="answer"],[class*="markdown"],[class*="footer"]');
          return {
            btn: `${e.tagName.toLowerCase()}.${(typeof e.className === 'string' ? e.className : '').slice(0, 40)}`,
            aria: e.getAttribute('aria-label') || '',
            tid: e.getAttribute('data-testid') || '',
            parent: anc
              ? `${anc.tagName.toLowerCase()}.${(typeof anc.className === 'string' ? anc.className : '').split(' ').join('.')}`.slice(0, 60)
              : 'NONE',
          };
        });
      return { big, copies };
    },
    { t: PROMPT, noise: NOISE },
  );
  console.log('[inspect] TOP 回复容器候选:\n' + JSON.stringify(top.big, null, 2));
  console.log('[inspect] 复制按钮(含限定父级):\n' + JSON.stringify(top.copies, null, 2));

  // ===== 第 6 步：纯图标按钮扫描（DeepSeek 踩坑补充）=====
  // 有些站点的操作栏（复制/重新生成/点赞）是纯 SVG 图标：无 aria-label、无 title、
  // class 里也不含 copy —— 关键词扫描必然落空。此时唯一稳定的锚点是图标的 <path d> 数据，
  // 可用 div[role="button"]:has(path[d^="<前缀>"]) 定位。
  const icons = await page.evaluate(
    ({ noise }) => {
      const inNoise = (e: Element) => !!e.closest(noise);
      return Array.from(document.querySelectorAll('[role="button"],button'))
        .filter((e) => !inNoise(e) && (e as HTMLElement).offsetParent !== null)
        .filter((e) => (e.textContent || '').trim().length === 0 && !e.getAttribute('aria-label'))
        .filter((e) => !!e.querySelector('path'))
        .slice(0, 12)
        .map((e) => ({
          d: (e.querySelector('path')?.getAttribute('d') || '').slice(0, 26),
          cls: (typeof e.className === 'string' ? e.className : '').slice(0, 46),
          suggest: `${e.tagName.toLowerCase()}[role="button"]:has(path[d^="${(e.querySelector('path')?.getAttribute('d') || '').slice(0, 18)}"])`,
        }));
    },
    { noise: NOISE },
  );
  console.log('[inspect] 纯图标按钮(无 aria/无文本，靠 SVG path 定位):\n' + JSON.stringify(icons, null, 2));

  await page.screenshot({ path: SHOT, fullPage: false }).catch(() => {});
  console.log(`[inspect] 已截图: ${SHOT}`);
  console.log(
    `[inspect] —— 回填提示 ——\n` +
      `  inputSelector: 上方「✅ 命中输入框」那一行\n` +
      `  sendButtonSelector: 上方「发送按钮」那一行\n` +
      `  copyButtonSelector: 用「复制按钮(含限定父级)」里 parent 限定 btn，避开用户消息上的同款按钮；\n` +
      `                      若该段为空，改看「纯图标按钮」里的 suggest（DeepSeek 这类无 aria 的站点）\n` +
      `  responseContainerSelector: 「TOP 回复容器候选」里不含提示词、正文最完整的那个\n` +
      `  stopButtonSelector: stops 全程为空则留空，走信号 B`,
  );

  await mgr.close();
}

main().catch((e) => {
  console.error('[inspect] error:', e);
  process.exit(1);
});
