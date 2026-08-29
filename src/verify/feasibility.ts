/**
 * P(-1) 可行性验证 + 选择器采集（启发式自动扫描 + 用户确认）。
 *
 * 目标：在【有网 + 已登录账号】环境下，逐 Provider 验证三件前置风险，
 * 并把后续 P2 需要的精确选择器一次性采集到 data/verification-results.json。
 *
 * 三项验证：
 *   1) 反检测：能否稳定登录 + 保持 session 不被封
 *   2) 模拟粘贴：contenteditable 输入框能否正常捕获 CDP Input.insertText
 *   3) 信号 A：能否拿到"停止生成/发送恢复"按钮的精确选择器
 *
 * 采集方式（v2）：
 *   脚本自动发送一条测试消息，用 Playwright 的关键词正则（aria-label /
 *   data-testid 模糊匹配）扫描「停止生成」「复制」按钮与回复容器，
 *   打印候选 selector + 回复文本预览，用户只需 y/n 确认即可；
 *   若扫描未命中（无 a11y 属性 / 生成过快），回退到手动采集作为 fallback。
 *
 * 运行：npm run verify:p-1                        （遍历全部 Provider）
 *       npm run verify:p-1 -- --provider gemini  （仅验证指定，可逗号多选）
 * 产出：data/verification-results.json（增量合并，已验证的 Provider 不会被覆盖）
 */
import { chromium, Browser, BrowserContext, Page } from 'playwright';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';

interface Target {
  name: string;
  url: string;
  loginUrl: string;
  inputSelectorGuess: string;
}

const TARGETS: Target[] = [
  { name: 'chatgpt', url: 'https://chatgpt.com', loginUrl: 'https://chatgpt.com/auth', inputSelectorGuess: 'div[contenteditable="true"][role="textbox"]' },
  { name: 'claude',  url: 'https://claude.ai',  loginUrl: 'https://claude.ai/login', inputSelectorGuess: 'div[contenteditable="true"]' },
  { name: 'gemini',  url: 'https://gemini.google.com', loginUrl: 'https://accounts.google.com', inputSelectorGuess: 'div[contenteditable="true"]' },
  { name: 'deepseek', url: 'https://chat.deepseek.com', loginUrl: 'https://chat.deepseek.com', inputSelectorGuess: 'div[contenteditable="true"]' },
  { name: 'qwen',     url: 'https://chat.qwen.ai',     loginUrl: 'https://chat.qwen.ai',     inputSelectorGuess: 'div[contenteditable="true"]' },
  { name: 'qianwen', url: 'https://www.qianwen.com',   loginUrl: 'https://www.qianwen.com',   inputSelectorGuess: 'div[contenteditable="true"]' },
  { name: 'yuanbao', url: 'https://yuanbao.tencent.com', loginUrl: 'https://yuanbao.tencent.com', inputSelectorGuess: 'div[contenteditable="true"]' },
];

interface ProviderResult {
  provider: string;
  url: string;
  loginUrlFragment: string;
  inputSelector: string;
  inputType: 'contenteditable' | 'textarea' | 'input';
  stopButtonSelector: string;
  copyButtonSelector: string;
  responseContainerSelector: string;
  pasteWorks: boolean;
  loginOk: boolean;
  notes: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '../../data/verification-results.json');

// 自动扫描用的关键词选择器（覆盖主流产品的 a11y 语义词）
const SCAN_PROMPT = '请写一段大约200字的中文短文，介绍人工智能的应用。';
const STOP_SELECTORS = [
  'button[aria-label*="stop" i]',
  'button[aria-label*="停止" i]',
  'button[aria-label*="abort" i]',
  'button[aria-label*="generating" i]',
  'button[aria-label*="生成中" i]',
  'button[data-testid*="stop" i]',
  'button[data-testid*="abort" i]',
  'button[data-testid*="generating" i]',
].join(', ');
const COPY_SELECTORS = [
  'button[aria-label*="copy" i]',
  'button[aria-label*="复制" i]',
  'button[aria-label*="copy code" i]',
  'button[data-testid*="copy" i]',
].join(', ');
/** 把一个元素转成稳定 selector：优先 data-testid → aria-label → id（无则空串） */
function selectorOf(el: Element): string {
  const testid = el.getAttribute('data-testid');
  if (testid) return `[data-testid="${testid}"]`;
  const label = el.getAttribute('aria-label');
  if (label) return `[aria-label="${label}"]`;
  const id = el.id;
  if (id) return `#${id}`;
  return '';
}

/** 清空 contenteditable / textarea 里的现有文本 */
async function clearInput(page: Page, selector: string): Promise<void> {
  try {
    await page.focus(selector);
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
  } catch {
    /* 输入框可能未就绪，忽略 */
  }
}

/** 扫描「停止生成」按钮（信号A）：生成窗口内高频轮询，命中即返回 selector */
async function scanStopButton(page: Page): Promise<string | null> {
  const deadline = Date.now() + 12000;
  let best: string | null = null;
  while (Date.now() < deadline) {
    const candidates = await page
      .$$eval(STOP_SELECTORS, (els: Element[]): string[] =>
        els
          .map((el) => {
            const t = el.getAttribute('data-testid');
            if (t) return `[data-testid="${t}"]`;
            const l = el.getAttribute('aria-label');
            if (l) return `[aria-label="${l}"]`;
            const id = el.id;
            if (id) return `#${id}`;
            return '';
          })
          .filter(Boolean)
      )
      .catch(() => []);
    const pick = pickStop(candidates);
    if (pick) {
      best = pick;
      break;
    }
    await page.waitForTimeout(200);
  }
  return best;
}

/**
 * 从候选停止按钮里挑最可信的一个。
 * 过滤掉「更多选项 / 菜单 / 设置 / 密码管理」这类长描述按钮（它们常因含“停止”字样误命中），
 * 在剩余里优先最短 label（真正的停止按钮 label 简短，如 Stop / 停止生成）。
 */
function pickStop(sels: string[]): string | null {
  const clean = sels.filter(
    (s) => !/options|option|menu|菜单|更多|设置|manage|管理|功能|authenticator|more/i.test(s)
  );
  const pool = clean.length ? clean : sels;
  if (!pool.length) return null;
  return pool.slice().sort((a, b) => a.length - b.length)[0];
}

/** 扫描「复制」按钮：回复完成后才出现，等待最长 90s */
async function scanCopyButton(page: Page): Promise<string | null> {
  // 先等到任意复制按钮出现（回复区复制按钮在生成完成后才渲染）
  const appeared = await page
    .waitForSelector(COPY_SELECTORS, { timeout: 90000 })
    .catch(() => null);
  if (!appeared) return null;
  // 收集全部复制候选，排除“复制提示词/Copy prompt”这类针对用户输入的按钮，
  // 在剩余里优先最后一个（回复区复制按钮通常位于消息流末尾）。
  const sels = await page
    .$$eval(COPY_SELECTORS, (els: Element[]): string[] =>
      els
        .map((el) => {
          const t = el.getAttribute('data-testid');
          if (t) return `[data-testid="${t}"]`;
          const l = el.getAttribute('aria-label');
          if (l) return `[aria-label="${l}"]`;
          const id = el.id;
          if (id) return `#${id}`;
          return '';
        })
        .filter(Boolean)
    )
    .catch(() => []);
  const nonPrompt = sels.filter((s) => !/prompt|提示词|您的提示|user|query/i.test(s));
  const pool = nonPrompt.length ? nonPrompt : sels;
  if (!pool.length) return null;
  return pool[pool.length - 1];
}

/**
 * 从复制按钮定位 AI 回复容器，转成稳定 selector。
 * 两遍策略：
 *   ① 从复制按钮向上遍历祖先，取最内层「含文本 + 有语义属性」的容器
 *      （data-testid / role / 含 message|turn|author|assistant… 的 class 或属性）。
 *      复制按钮若是独立工具栏（兄弟结构），① 爬不到则进入 ②。
 *   ② 页面级搜索：在所有 message/turn/article/markdown 候选里，挑离复制按钮
 *      最近且含大量文本的那个作为容器（距离取中心点欧氏距离）。
 * 注意：$eval / $$eval 的回调运行在浏览器内，所有的 toSel/isSemantic 必须内联定义。
 */
async function deriveContainer(page: Page, copySelector: string): Promise<string> {
  // ① 祖先遍历：取最内层含文本且有语义属性的容器（本就是复制按钮的祖先，必然包含它）
  let candidate = await page
    .$eval(copySelector, (el: Element): string => {
      const toSel = (n: Element): string => {
        const t = n.getAttribute('data-testid');
        if (t) return `[data-testid="${t}"]`;
        const r = n.getAttribute('role');
        if (r) return `[role="${r}"]`;
        const cls =
          typeof n.className === 'string'
            ? n.className.split(/\s+/).find((c) => /message|turn|conversation|response|reply|assistant|bot|ai|prompt|query/i.test(c))
            : '';
        if (cls) return `.${cls}`;
        for (const a of Array.from(n.attributes)) {
          if (/message|turn|author|role|assistant|response|conversation/i.test(`${a.name}=${a.value}`)) {
            return `[${a.name}="${a.value}"]`;
          }
        }
        return n.tagName.toLowerCase();
      };
      const isSemantic = (n: Element): boolean => {
        if (n.getAttribute('data-testid') || n.getAttribute('role')) return true;
        if (/message|turn|conversation|response|reply|assistant|bot|ai|prompt|query/i.test(typeof n.className === 'string' ? n.className : '')) return true;
        for (const a of Array.from(n.attributes)) {
          if (/message|turn|author|role|assistant|response|conversation/i.test(`${a.name}=${a.value}`)) return true;
        }
        return false;
      };
      let node: Element | null = el.parentElement;
      let fallback = '';
      while (node && node !== document.body) {
        if ((node.textContent || '').trim().length > 40) {
          if (isSemantic(node)) return toSel(node); // 最内层语义容器，直接返回
          if (!fallback) fallback = toSel(node); // 记录第一个含文本的祖先作兜底
        }
        node = node.parentElement;
      }
      return fallback;
    })
    .catch(() => '');

  // ② 若祖先未命中，浏览器内直接找「包含复制按钮」的最小消息容器
  //    （解决同屏多个 role="article" 时误选用户提问那条的问题；不再用距离最近）
  if (!candidate) {
    candidate = await page
      .evaluate((copySel: string): string => {
        const copyBtn = document.querySelector(copySel);
        if (!copyBtn) return '';
        const list =
          '[data-testid*="message" i], [data-testid*="turn" i], [role="article"], article, [class*="message" i], [class*="turn" i], [class*="response" i], [class*="markdown" i], [class*="prose" i], [class*="conversation" i]';
        let best: Element | null = null;
        let bestSize = Infinity;
        for (const el of Array.from(document.querySelectorAll(list))) {
          if (!el.contains(copyBtn)) continue; // 必须真正包含复制按钮
          if ((el.textContent || '').trim().length < 40) continue;
          const size = (el.textContent || '').length;
          if (size < bestSize) {
            bestSize = size;
            best = el;
          }
        }
        if (!best) return '';
        const t = best.getAttribute('data-testid');
        if (t) return `[data-testid="${t}"]`;
        const r = best.getAttribute('role');
        if (r) return `[role="${r}"]`;
        const cls =
          typeof best.className === 'string'
            ? best.className.split(/\s+/).find((c: string) => /message|turn|conversation|response|reply|assistant|bot|ai|prompt|query/i.test(c))
            : '';
        if (cls) return `.${cls}`;
        return best.tagName.toLowerCase();
      }, copySelector)
      .catch(() => '');
  }

  // ③ 校验：候选选择器解析出的全部元素中，至少有一个真正包含复制按钮。
  //    否则视为假阳性（格式对但指向错误实例），判扫描失败、走手动回退。
  if (candidate) {
    const valid = await page
      .evaluate(
        (args: { cSel: string; bSel: string }): boolean => {
          const b = document.querySelector(args.bSel);
          if (!b) return false;
          return Array.from(document.querySelectorAll(args.cSel)).some((c) => c.contains(b));
        },
        { cSel: candidate, bSel: copySelector }
      )
      .catch(() => false);
    if (!valid) return '';
  }

  // ④ 拒绝「裸标签」容器（如 chat-app / article）：无区分属性，过于宽泛，
  //    命中等于没定位到回复，强制走手动回退。
  if (candidate && !/[[.#]/.test(candidate)) return '';

  return candidate;
}

async function question(rl: any, prompt: string, fallback = ''): Promise<string> {
  const ans = (await rl.question(prompt)).trim();
  return ans || fallback;
}

async function verifyOne(rl: any, t: Target): Promise<ProviderResult> {
  console.log(`\n==================== 验证 ${t.name} ====================`);
  const browser: Browser = await chromium.launch({
    headless: false,
    args: ['--disable-blink-features=AutomationControlled'],
  });
  const ctx: BrowserContext = await browser.newContext();
  const page: Page = await ctx.newPage();

  const result: ProviderResult = {
    provider: t.name,
    url: t.url,
    loginUrlFragment: t.loginUrl,
    inputSelector: t.inputSelectorGuess,
    inputType: 'contenteditable',
    stopButtonSelector: '',
    copyButtonSelector: '',
    responseContainerSelector: '',
    pasteWorks: false,
    loginOk: false,
    notes: '',
  };

  try {
    await page.goto(t.url, { waitUntil: 'domcontentloaded' });
    console.log(`[1] 反检测：当前页面已打开。请确认是否已登录、是否被风控/验证码拦截。`);
    console.log(`    若未登录，请现在在浏览器里登录 ${t.name}。`);
    await question(rl, '    登录完成后按 Enter 继续...');
    result.loginOk = true;

    // 2) 模拟粘贴验证
    try {
      await page.waitForSelector(t.inputSelectorGuess, { timeout: 30000 });
      const tag = await page
        .$eval(t.inputSelectorGuess, (el) => el.tagName.toLowerCase())
        .catch(() => 'div');
      result.inputType =
        tag === 'textarea' || tag === 'input' ? (tag as ProviderResult['inputType']) : 'contenteditable';

      await page.focus(t.inputSelectorGuess);
      const client = await page.context().newCDPSession(page);
      await client.send('Input.insertText', { text: 'P(-1) 粘贴验证' });
      const value = await page
        .$eval(t.inputSelectorGuess, (el) => (el as HTMLElement).innerText)
        .catch(() => '');
      result.pasteWorks = value.includes('P(-1) 粘贴验证');
      console.log(
        `[2] 模拟粘贴：${result.pasteWorks ? '✅ 粘贴被正常捕获' : '❌ 粘贴未捕获，可能需改用 paste 事件'}；输入框类型=${result.inputType}`
      );
      const snippet = await page.$eval(t.inputSelectorGuess, (el) => el.outerHTML).catch(() => '');
      console.log('    输入框 HTML 片段（用于确认选择器）：');
      console.log('    ' + snippet.slice(0, 240).replace(/\n/g, ' '));
    } catch (e) {
      console.log('[2] 模拟粘贴：未找到输入框，请手动确认选择器。', String(e).split('\n')[0]);
    }

    // 3) 启发式自动扫描选择器（无需 DevTools）
    console.log('\n[3] 自动扫描选择器：即将发送一条测试消息并扫描「停止生成 / 复制」按钮与回复容器。');
    await clearInput(page, result.inputSelector);
    const sendClient = await page.context().newCDPSession(page);
    await sendClient.send('Input.insertText', { text: SCAN_PROMPT });
    console.log(`    已填入测试消息：“${SCAN_PROMPT}”`);
    console.log('    发送中…（若未自动发出，请在浏览器手动发送，脚本会继续等待回复）');
    await page.keyboard.press('Enter');

    console.log('    扫描「停止生成」按钮（信号A）…');
    const stopSel = await scanStopButton(page);
    console.log(`    → ${stopSel || '（未命中：可能生成过快或无 a11y 属性）'}`);

    console.log('    等待回复完成并扫描「复制」按钮（最长 90s）…');
    const copySel = await scanCopyButton(page);
    console.log(`    → ${copySel || '（未命中）'}`);

    let containerSel = '';
    let preview = '';
    if (copySel) {
      containerSel = await deriveContainer(page, copySel);
      // 直接从复制按钮向上找最近的大段文本，预览即当条回复本身（避免 article tag 取到旧消息）
      preview = await page
        .$eval(copySel, (el: Element): string => {
          let node: Element | null = el.parentElement;
          while (node && node !== document.body) {
            const t = (node.textContent || '').trim();
            if (t.length > 40) return t.slice(0, 120);
            node = node.parentElement;
          }
          return (el.textContent || '').slice(0, 120);
        })
        .catch(() => '');
    }

    console.log('\n    自动扫描结果：');
    console.log('    停止按钮  :', stopSel || '(空)');
    console.log('    复制按钮  :', copySel || '(空)');
    console.log('    回复容器  :', containerSel || '(空)');
    if (preview) console.log('    回复文本预览:', JSON.stringify(preview));

    const confirm = (await question(rl, '\n    以上扫描结果是否正确？(y/n) [y]: ', 'y')).toLowerCase();
    if (confirm === 'y' || confirm === '') {
      result.stopButtonSelector = stopSel || '';
      result.copyButtonSelector = copySel || '';
      result.responseContainerSelector = containerSel || '';
      // 命中的直接用；未命中的补一次手动输入（可回车跳过）
      if (!stopSel) result.stopButtonSelector = await question(rl, '    「停止生成」未命中，请手动填选择器（回车跳过）: ');
      if (!copySel) result.copyButtonSelector = await question(rl, '    「复制」未命中，请手动填选择器（回车跳过）: ');
      if (!containerSel) result.responseContainerSelector = await question(rl, '    回复容器未命中，请手动填选择器（回车跳过）: ');
    } else {
      console.log('    → 进入手动采集流程（在 DevTools 右键元素复制 selector）');
      result.stopButtonSelector = await question(rl, '    「停止生成」按钮选择器 (信号A): ');
      result.copyButtonSelector = await question(rl, '    「复制」按钮选择器: ');
      result.responseContainerSelector = await question(rl, '    AI 回复容器选择器: ');
    }

    result.loginUrlFragment = await question(rl, `    登录页 URL 片段 [${t.loginUrl}]: `, t.loginUrl);
    result.notes = await question(rl, '    其他备注（如反检测异常/特殊坑）: ');
  } catch (err) {
    console.error(`[FAIL] ${t.name}:`, err);
  } finally {
    await browser.close();
  }

  return result;
}

/** 解析 --provider 参数（支持逗号分隔多选；不传则全跑） */
function parseProviderArg(argv: string[]): string[] | null {
  const idx = argv.indexOf('--provider');
  if (idx === -1) return null;
  const val = argv[idx + 1];
  if (!val) return null;
  return val
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  const onlyNames = parseProviderArg(process.argv);
  const targets = onlyNames
    ? TARGETS.filter((t) => onlyNames.includes(t.name))
    : TARGETS;

  if (onlyNames && targets.length === 0) {
    console.error(`[ERROR] 未匹配到任何 Provider。可用: ${TARGETS.map((t) => t.name).join(', ')}`);
    process.exit(1);
  }

  console.log('=== AI Runtime v2.0 · P(-1) 可行性验证 ===');
  if (onlyNames) {
    console.log(`本次仅验证：${targets.map((t) => t.name).join(', ')}（其余已验证的 Provider 不会被覆盖）`);
  } else {
    console.log('本脚本会逐个打开各 Provider（可见浏览器），请配合手动登录。');
  }
  console.log('登录后将自动发送测试消息并扫描选择器，你只需 y/n 确认，无需 DevTools。');

  const results: ProviderResult[] = [];

  for (const t of targets) {
    results.push(await verifyOne(rl, t));
  }
  rl.close();

  // 增量合并：保留已验证过的其它 Provider，本次结果按 provider 字段覆盖
  let merged: ProviderResult[] = [];
  if (fs.existsSync(OUT)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT, 'utf-8')) as ProviderResult[];
      if (Array.isArray(prev)) merged = prev;
    } catch {
      /* 旧文件损坏则忽略，用本次结果重建 */
    }
  }
  for (const r of results) {
    const i = merged.findIndex((m) => m.provider === r.provider);
    if (i >= 0) merged[i] = r;
    else merged.push(r);
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(merged, null, 2), 'utf-8');
  console.log(`\n✅ 采集完成，结果已写入（增量合并，已验证的 Provider 已保留）：\n   ${OUT}`);
  console.log('把该 JSON 发回给开发者，即可回填各 Adapter 的 CONFIG 并精修 P2。');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
