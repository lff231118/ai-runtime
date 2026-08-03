/**
 * 归因验证脚本 —— 排除「轻量修复就够」的可能性，再决定要不要升级方案
 *
 * 背景：此前诊断称「XHR 的单一 ReadableStream 被页面消费导致拿不到 body」。
 * 该归因存疑：Playwright 的 response.text() 底层同样走 CDP Network.getResponseBody，
 * 从浏览器网络缓存取数，理论上不依赖页面 JS 是否消费过 stream。
 *
 * 本脚本在【同一个页面、同一次对话】里并排跑两条路径，逐请求对比：
 *   路径 A：Playwright page.on('response') → response.text()（带超时包装）
 *   路径 B：CDP Network 域 → Network.getResponseBody（按 requestId）
 *
 * 三个互斥假设，用结果直接判定：
 *   H1「分支漏写」   → A 正常返回 body   ⇒ 轻量修复即可，无需换机制
 *   H2「技术上拿不到」→ A 抛错          ⇒ 看错误信息决定
 *   H3「流式等待语义」→ A 超时不 resolve ⇒ 与 fetch/XHR 无关，是 SSE 未关闭；
 *                                        必须用裸 CDP 在任意时刻取缓冲
 *
 * 同时输出（验证第 1 条「相对 URL 匹配失败」）：
 *   - Playwright response.url() 是否为绝对 URL
 *   - CDP request.url 是否为绝对 URL
 *   - resourceType（xhr / fetch），确认各家实际通道
 *
 * 运行：npx tsx src/debug/verify-response-text.ts --provider=qwen
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserManager, sessionPath } from '../browser/BrowserManager.js';
import { ProviderAdapter } from '../providers/base.js';
import { QwenAdapter } from '../providers/qwen.js';
import { DeepSeekAdapter } from '../providers/deepseek.js';
import { GeminiAdapter } from '../providers/gemini.js';
import { ClaudeAdapter } from '../providers/claude.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '../../data/protocol-probe');

const ADAPTERS: Record<string, () => ProviderAdapter> = {
  qwen: () => new QwenAdapter(),
  deepseek: () => new DeepSeekAdapter(),
  gemini: () => new GeminiAdapter(),
  claude: () => new ClaudeAdapter(),
  chatgpt: () => new ChatGptAdapter(),
};
const FORCE_HEADED = new Set(['claude', 'chatgpt']);
const PROMPT = '用一句话介绍北京';
const COLLECT_MS = 45000;
const TEXT_TIMEOUT_MS = 25000; // response.text() 的判定阈值：超过即认定「不 resolve」

type Outcome =
  | { kind: 'ok'; len: number; head: string; ms: number }
  | { kind: 'error'; msg: string; ms: number }
  | { kind: 'timeout'; ms: number };

interface Row {
  url: string;
  method: string;
  resourceType: string;
  status?: number;
  contentType?: string;
  urlIsAbsolute: boolean;
  /** 路径 A：Playwright response.text() */
  pw?: Outcome;
  /** 路径 B：CDP Network.getResponseBody */
  cdpLen?: number;
  cdpErr?: string;
  cdpUrlIsAbsolute?: boolean;
}

const STATIC = /\.(js|css|png|svg|woff2?|gif|ico|jpg|jpeg|webp|mp4|map)(\?|$)/i;
const isAbs = (u: string) => /^https?:\/\//i.test(u);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<{ v?: T; timedOut?: boolean }> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.then((v) => ({ v })),
    new Promise<{ timedOut: boolean }>((res) => {
      t = setTimeout(() => res({ timedOut: true }), ms);
    }),
  ]).finally(() => clearTimeout(t!)) as Promise<{ v?: T; timedOut?: boolean }>;
}

async function run(provider: string) {
  const adapter = ADAPTERS[provider]();
  const headless = process.env.PROBE_HEADLESS ? true : !FORCE_HEADED.has(provider);
  const bm = new BrowserManager();
  await bm.launch({ headless, stealth: true });
  const ctx = await bm.newContext(sessionPath(provider));
  const page = await ctx.newPage();

  // ===== 路径 B：CDP Network 域 =====
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable', {
    maxTotalBufferSize: 100_000_000,
    maxResourceBufferSize: 50_000_000,
  } as any);
  const cdpByUrl = new Map<string, { rid: string; url: string; method: string }>();
  cdp.on('Network.requestWillBeSent', (e: any) => {
    if (e.request?.method !== 'POST') return;
    if (STATIC.test(e.request.url)) return;
    cdpByUrl.set(e.request.url, { rid: e.requestId, url: e.request.url, method: e.request.method });
  });

  // ===== 路径 A：Playwright response.text() =====
  const rows: Row[] = [];
  const pending: Promise<void>[] = [];

  page.on('response', (resp) => {
    const req = resp.request();
    if (req.method() !== 'POST') return;
    const url = resp.url();
    if (STATIC.test(url)) return;

    const row: Row = {
      url,
      method: req.method(),
      resourceType: req.resourceType(),
      status: resp.status(),
      contentType: resp.headers()['content-type'],
      urlIsAbsolute: isAbs(url),
    };
    rows.push(row);

    // ★ 核心验证：直接调 response.text()，看是 OK / 报错 / 超时不 resolve
    const t0 = Date.now();
    pending.push(
      withTimeout(resp.text(), TEXT_TIMEOUT_MS)
        .then((r) => {
          const ms = Date.now() - t0;
          if (r.timedOut) {
            row.pw = { kind: 'timeout', ms };
          } else {
            const s = r.v ?? '';
            row.pw = { kind: 'ok', len: s.length, head: s.slice(0, 90).replace(/\n/g, '\\n'), ms };
          }
        })
        .catch((e: any) => {
          row.pw = { kind: 'error', msg: e?.message ?? String(e), ms: Date.now() - t0 };
        }),
    );
  });

  const log: string[] = [];
  const say = (s: string) => {
    console.log(s);
    log.push(s);
  };

  try {
    await adapter.openNewChat(page);
    await page.waitForTimeout(adapter.config.readyDelayMs ?? 2000);
    if (/login|signin|signup|auth/i.test(page.url())) {
      say(`⚠️ session 失效，停在登录页：${page.url()}`);
      await bm.close();
      return;
    }
    await adapter.sendPrompt(page, PROMPT);
    say('✅ 提示词已发送，开始并排采集…');

    const container = adapter.config.responseContainerSelector;
    if (container) {
      await page.waitForSelector(container, { timeout: COLLECT_MS }).catch(() => {});
    }
    // 给流足够时间跑完 + 让 response.text() 有机会 resolve/超时
    await page.waitForTimeout(TEXT_TIMEOUT_MS + 5000);

    // ===== 路径 B 取 body =====
    for (const row of rows) {
      const hit = cdpByUrl.get(row.url);
      if (!hit) continue;
      row.cdpUrlIsAbsolute = isAbs(hit.url);
      try {
        const r = (await cdp.send('Network.getResponseBody', { requestId: hit.rid })) as any;
        const body = r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body;
        row.cdpLen = body.length;
      } catch (e: any) {
        row.cdpErr = e?.message ?? String(e);
      }
    }
    await Promise.allSettled(pending);
  } catch (e: any) {
    say(`❌ 运行异常：${e?.message ?? String(e)}`);
  } finally {
    await bm.close().catch(() => {});
  }

  // ===== 报告 =====
  say('');
  say(`========== ${provider} 归因验证 ==========`);
  say(`Playwright response.text() 超时阈值：${TEXT_TIMEOUT_MS}ms`);
  say('');
  const interesting = rows.filter(
    (r) =>
      /chat|conversation|completion|generate|message|stream/i.test(r.url) ||
      /event-stream|ndjson/i.test(r.contentType ?? ''),
  );
  const show = interesting.length ? interesting : rows;
  say(`POST 请求共 ${rows.length} 个，其中对话相关 ${interesting.length} 个：`);
  say('');
  for (const r of show) {
    const pw = r.pw;
    const pwStr =
      pw?.kind === 'ok'
        ? `OK len=${pw.len} (${pw.ms}ms)`
        : pw?.kind === 'error'
          ? `ERROR ${pw.msg} (${pw.ms}ms)`
          : pw?.kind === 'timeout'
            ? `TIMEOUT 未 resolve (>${pw.ms}ms)`
            : '(未触发)';
    say(`• ${r.url}`);
    say(`    resourceType=${r.resourceType}  status=${r.status}  ct=${r.contentType ?? '?'}`);
    say(`    [A] Playwright response.text() : ${pwStr}`);
    say(
      `    [B] CDP getResponseBody         : ${r.cdpLen != null ? `OK len=${r.cdpLen}` : `ERR ${r.cdpErr ?? '未匹配到 requestId'}`}`,
    );
    say(
      `    URL 形态: playwright=${r.urlIsAbsolute ? '绝对' : '相对'} cdp=${r.cdpUrlIsAbsolute == null ? 'n/a' : r.cdpUrlIsAbsolute ? '绝对' : '相对'}`,
    );
    if (pw?.kind === 'ok' && pw.head) say(`    head: ${pw.head}`);
    say('');
  }

  // 结论判定
  const conv = show.filter((r) => (r.cdpLen ?? 0) > 200 || (r.pw?.kind === 'ok' && r.pw.len > 200));
  const target = conv[0] ?? show[0];
  say('---------- 假设判定 ----------');
  if (!target) {
    say('无候选请求，无法判定。');
  } else {
    const a = target.pw;
    if (a?.kind === 'ok' && a.len > 0) {
      say(`✅ H1 成立：response.text() 正常返回 ${a.len} 字节 ⇒ 原代码是分支漏写，轻量修复即可。`);
    } else if (a?.kind === 'error') {
      say(`⚠️ H2 成立：response.text() 抛错 → ${a.msg}`);
    } else if (a?.kind === 'timeout') {
      say(
        `⚠️ H3 成立：response.text() 在 ${TEXT_TIMEOUT_MS}ms 内未 resolve（流式未关闭的等待语义），` +
          `与 fetch/XHR 无关；同请求 CDP getResponseBody ${target.cdpLen != null ? `拿到 ${target.cdpLen} 字节 ⇒ 裸 CDP 是必要的` : '也失败'}。`,
      );
    } else {
      say('❓ response.text() 未被触发，检查监听是否命中。');
    }
    say(`resourceType=${target.resourceType}（fetch/xhr 通道确认）`);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, `verify-${provider}.txt`), log.join('\n'), 'utf8');
  say(`\n明细已写入 data/protocol-probe/verify-${provider}.txt`);
}

async function main() {
  const eq = process.argv.find((a) => a.startsWith('--provider='));
  const sp = process.argv.indexOf('--provider');
  const only = eq?.split('=')[1] ?? (sp >= 0 ? process.argv[sp + 1] : undefined);
  const providers = only ? [only] : ['qwen', 'deepseek'];
  for (const p of providers) {
    console.log(`\n───────── 验证 ${p} ─────────`);
    await run(p);
  }
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
