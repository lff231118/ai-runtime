/**
 * Gemini 打开态诊断。
 *
 * 目的：probe-protocol 在 gemini 上「代理已通、页面能开，但 30s 等不到输入框」。
 * 需要区分三种情况：
 *   1. session 失效 → 被重定向到 accounts.google.com（登录页）
 *   2. headless 被风控 → 停在 sorry/challenge 页或空壳
 *   3. 选择器过期 → 页面正常但 div[contenteditable] 不存在（Angular 改结构）
 *
 * 用法：
 *   AIRUNTIME_PROXY=http://127.0.0.1:7897 npx tsx src/debug/diag-gemini.ts
 *   AIRUNTIME_PROXY=http://127.0.0.1:7897 npx tsx src/debug/diag-gemini.ts --headed
 */
import path from 'node:path';
import fs from 'node:fs';
import { BrowserManager } from '../browser/BrowserManager.js';

const OUT_DIR = path.resolve('data/protocol-probe');

// 候选输入框选择器：从最具体到最宽松，逐个探测命中情况
const INPUT_CANDIDATES = [
  'div.ql-editor[contenteditable="true"]',
  'div[contenteditable="true"]',
  'rich-textarea div[contenteditable]',
  '[role="textbox"]',
  'textarea',
  'input[type="text"]',
];

// 登录/风控页特征
const LOGIN_HINTS = ['accounts.google.com', '/signin', '/ServiceLogin', 'sorry/index'];

async function main(): Promise<void> {
  const headed = process.argv.includes('--headed');
  const proxy = process.env.AIRUNTIME_PROXY ?? process.env.HTTPS_PROXY;
  console.log(`[diag] headless=${!headed} proxy=${proxy ?? '(无)'}`);

  const bm = new BrowserManager();
  await bm.launch({ headless: !headed, stealth: true });
  const sessionPath = path.resolve('data/sessions/gemini.json');
  const ctx = await bm.newContext(fs.existsSync(sessionPath) ? sessionPath : undefined);
  const page = await ctx.newPage();

  const consoleErrs: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrs.push(m.text().slice(0, 160));
  });

  try {
    console.log('[diag] goto https://gemini.google.com ...');
    const resp = await page.goto('https://gemini.google.com', {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    console.log(`[diag] 导航 HTTP ${resp?.status() ?? 'n/a'}`);

    // 给 Angular 水合时间
    await page.waitForTimeout(6000);

    const url = page.url();
    const title = await page.title().catch(() => '(取不到)');
    console.log(`\n[diag] 最终 URL   : ${url}`);
    console.log(`[diag] 页面 title : ${title}`);

    const isLogin = LOGIN_HINTS.some((h) => url.includes(h));
    console.log(`[diag] 疑似登录/风控页: ${isLogin ? 'YES ← session 失效或被风控' : 'no'}`);

    // 逐个候选选择器探测
    console.log('\n[diag] 输入框候选命中情况：');
    for (const sel of INPUT_CANDIDATES) {
      const n = await page.locator(sel).count().catch(() => -1);
      let visible = false;
      if (n > 0) visible = await page.locator(sel).first().isVisible().catch(() => false);
      console.log(`  ${n > 0 ? (visible ? '✓可见' : '△存在但不可见') : '✗无'}  count=${n}\t${sel}`);
    }

    // body 文本前 400 字（判断是不是「请登录」「浏览器不受支持」这类提示）
    const bodyText = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
    console.log(`\n[diag] body 文本前 400 字：\n  ${bodyText.slice(0, 400)}`);

    // 顶层自定义元素名（Angular 组件），用于判断主应用有没有挂载
    const tags = await page
      .evaluate(() => {
        const set = new Set<string>();
        document.querySelectorAll('*').forEach((el) => {
          const t = el.tagName.toLowerCase();
          if (t.includes('-')) set.add(t);
        });
        return [...set].slice(0, 40);
      })
      .catch(() => [] as string[]);
    console.log(`\n[diag] 自定义元素(${tags.length})：${tags.join(', ')}`);

    if (consoleErrs.length) {
      console.log(`\n[diag] 页面 console error（前5条）：`);
      consoleErrs.slice(0, 5).forEach((e) => console.log(`  - ${e}`));
    }

    // ===== 判定 =====
    const is429 = resp?.status() === 429 || url.includes('/sorry/index');
    const hasInput = await page
      .locator('div[contenteditable="true"]')
      .count()
      .then((n) => n > 0)
      .catch(() => false);
    console.log('\n========== 判定 ==========');
    if (is429) {
      const ipm = bodyText.match(/(?:IP 地址|IP address)[：:]\s*([^\s]+)/);
      console.log(`❌ 出口 IP 被 Google 风控（429 / sorry 页）${ipm ? `，当前出口 ${ipm[1]}` : ''}`);
      console.log('   → 与 session、选择器均无关。请在 Clash Verge 切换节点后重跑本脚本。');
      console.log('   → 优先试 JP / TW / SG 单节点（避开「自动选择」「负载均衡」，它们会跳到机房 IP）。');
    } else if (url.includes('accounts.google.com')) {
      console.log('❌ session 已失效，被重定向到 Google 登录页 → 需重新登录并保存 session。');
    } else if (!hasInput) {
      console.log('❌ 页面正常但输入框选择器未命中 → Gemini 前端结构可能已改，需重新侦察选择器。');
    } else {
      console.log('✅ 可用：页面正常、session 有效、输入框命中 → 可直接跑 probe-protocol。');
    }
    console.log('==========================');

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const shot = path.join(OUT_DIR, `diag-gemini-${headed ? 'headed' : 'headless'}.png`);
    await page.screenshot({ path: shot, fullPage: false });
    console.log(`\n[diag] 截图已存：${shot}`);

    const htmlPath = path.join(OUT_DIR, `diag-gemini-${headed ? 'headed' : 'headless'}.html`);
    fs.writeFileSync(htmlPath, await page.content());
    console.log(`[diag] HTML 已存：${htmlPath}`);
  } catch (e: any) {
    console.log(`[diag] 异常：${e?.message ?? e}`);
  } finally {
    await ctx.close().catch(() => {});
    await bm.close().catch(() => {});
  }
}

void main();
