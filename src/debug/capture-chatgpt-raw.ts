/**
 * 抓 chatgpt /backend-api/f/conversation 真实报文 + 结构分析
 * ------------------------------------------------------------------
 * 背景：Step 3 双轨验证里 chatgpt 一直 `netStatus: miss`——
 * 响应**匹配到了**（`candidateUrls` 里能看到 `/backend-api/f/conversation`，
 * 纯解析层抽不出文本。当前 `CHATGPT_PROTOCOL.contentFieldPath='v.message.content.parts'`，
 * 嫌疑根因是真实报文结构里正文挂在 `message.content.parts`、**没有 `v` 这一层**，
 * 导致 `chunk.v` 为 undefined → 逐块被跳过 → 净文本空。
 *
 * 本脚本（仿 probe-protocol.ts 的抓包流程，但聚焦 chatgpt + 自动结构分析）：
 *   1. 用 response.body()（原始 Buffer）+ 显式 toString('utf8')，与生产修复一致，
 *      绕开 Playwright 按 Content-Type 的 charset 探测（claude 那轮已证明有坑）。
 *   2. 监听 /backend-api/f/conversation，收集真实 SSE 报文。
 *   3. 自动分析（决定性证据，不靠猜）：
 *      - 首个 data 块顶层 key 有哪些
 *      - 是否有块含顶层 `v` 键（直接证伪/证实 `v.` 前缀假设）
 *      - 候选 path（message.content.parts / v.message.content.parts / message.parts ...）
 *        各自命中块数 + delta 拼接长度 + 最长块长度
 *      - message.content.parts 逐块长度序列（单调递增=疑似 cumulative，每块全量；
 *        否则=疑似 delta，每块增量）—— 决定 chunkMode 是否也要改
 *   4. 全文落盘 data/protocol-probe/chatgpt-raw-dump.txt 供手动复核。
 *
 * 运行（headed，需已保存 chatgpt 登录态）：
 *   cd /d d:\vscodeworkefile\workbuddy\ai-runtime
 *   set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
 *   set AIRUNTIME_PROXY=http://127.0.0.1:7897
 *   node_modules\.bin\tsx.cmd src\debug\capture-chatgpt-raw.ts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserManager, sessionPath } from '../browser/BrowserManager.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';
import { getByPath } from '../network/jsonPath.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '../../data/protocol-probe');
const PROMPT = '用三句话介绍北京的历史与现状';
const COLLECT_MS = 45000;
const PATHNAME_RE = /^\/backend-api\/f\/conversation/;

/** 与 parsers.ts 的 normalizeContent 保持一致，便于复现 parser 行为 */
function normalizeContent(v: any): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : '')).join('');
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

interface Captured {
  url: string;
  bodyText?: string;
  finished?: boolean;
  failed?: boolean;
  errorText?: string;
}

function analyzeConversation(body: string): void {
  const lines = body.split(/\r?\n/);
  const chunks: any[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      chunks.push(JSON.parse(payload));
    } catch {
      /* 非 JSON 行忽略 */
    }
  }

  console.log(`\n──── 报文结构分析 ────`);
  console.log(`解析出 ${chunks.length} 个 data JSON 块（去除了 [DONE]/空行）`);
  if (chunks.length === 0) {
    console.log(`⚠️ 没有任何可解析的 data 块，报文可能非预期格式`);
    return;
  }

  const firstKeys = Object.keys(chunks[0] ?? {});
  console.log(`首个块顶层 key：${firstKeys.join(', ')}`);
  const hasTopV = chunks.some((c) => c != null && typeof c === 'object' && 'v' in c);
  console.log(`是否有任意块含顶层 'v' 键：${hasTopV ? 'YES（v. 前缀假设可能成立）' : 'NO（v. 前缀假设不成立 → 根因坐实）'}`);

  const candidatePaths = [
    'message.content.parts',
    'v.message.content.parts',
    'message.parts',
    'v.message.parts',
    'message.content',
  ];
  console.log(`\n候选 contentFieldPath 实证（命中块数 / delta拼接长度 / 最长块长度 / 样例）：`);
  for (const p of candidatePaths) {
    const texts = chunks
      .map((c) => normalizeContent(getByPath(c, p)))
      .filter((x): x is string => x != null && x.length > 0);
    const delta = texts.join('');
    const cum = texts.reduce((a, b) => (b.length > a.length ? b : a), '');
    console.log(
      `  ${p.padEnd(22)} 命中=${String(texts.length).padStart(3)} ` +
        `deltaLen=${String(delta.length).padStart(5)} cumLen=${String(cum.length).padStart(5)} ` +
        `样例=${JSON.stringify((texts[0] ?? '').slice(0, 36))}`,
    );
  }

  // chunkMode 判定：看正确的 message.content.parts 逐块长度序列
  const series = chunks
    .map((c) => {
      const x = normalizeContent(getByPath(c, 'message.content.parts'));
      return x ? x.length : 0;
    })
    .filter((l) => l > 0);
  if (series.length >= 2) {
    const monotonic = series.every((l, i) => i === 0 || l >= series[i - 1]);
    console.log(`\nmessage.content.parts 逐块长度序列（前 14）：${series.slice(0, 14).join(',')}`);
    console.log(
      `长度单调非减=${monotonic} → ` +
        `${monotonic ? '疑似 cumulative（每块是全量文本，chunkMode 应为 cumulative）' : '疑似 delta（每块是增量，chunkMode 保持 delta）'}`,
    );
  } else {
    console.log(`\n⚠️ 仅 ${series.length} 个块含 parts 文本，不足以判断 chunkMode`);
  }

  // 结论提示
  const msgPartsHit = chunks.some((c) => normalizeContent(getByPath(c, 'message.content.parts')) != null);
  const vMsgHit = chunks.some((c) => normalizeContent(getByPath(c, 'v.message.content.parts')) != null);
  console.log(`\n──── 初步结论 ────`);
  console.log(`message.content.parts 能取到文本：${msgPartsHit ? 'YES' : 'NO'}`);
  console.log(`v.message.content.parts 能取到文本：${vMsgHit ? 'YES' : 'NO'}`);
  if (msgPartsHit && !vMsgHit) {
    console.log(`→ 根因确认：contentFieldPath 多了 'v.' 前缀，应改为 'message.content.parts'`);
  } else if (!msgPartsHit && !vMsgHit) {
    console.log(`→ 两个路径都没取到，结构比预期更不同，需手动看 chatgpt-raw-dump.txt`);
  } else if (vMsgHit) {
    console.log(`→ 现有 'v.message.content.parts' 居然能取到，需进一步看 dump，可能另有机制`);
  }
}

async function main(): Promise<void> {
  const adapter = new ChatGptAdapter();
  const bm = new BrowserManager();
  await bm.launch({ headless: false, stealth: true });
  const ctx = await bm.newContext(sessionPath('chatgpt'));
  const page = await ctx.newPage();

  const captured: Captured[] = [];
  const pending: Promise<void>[] = [];
  page.on('response', (resp) => {
    if (resp.request().method() !== 'POST') return;
    let pathname = '';
    try {
      pathname = new URL(resp.url()).pathname;
    } catch {
      return;
    }
    if (!PATHNAME_RE.test(pathname)) return;

    const info: Captured = { url: resp.url() };
    captured.push(info);
    // 必须在事件里立刻发起 body 读取（导航后 body 会丢）
    pending.push(
      resp
        .body()
        .then((buf) => {
          info.bodyText = (buf ?? Buffer.alloc(0)).toString('utf8');
          info.finished = true;
        })
        .catch((e: any) => {
          info.errorText = e?.message ?? String(e);
          info.failed = true;
        }),
    );
  });

  console.log(`🚀 chatgpt 抓包开始（headed，请勿操作窗口）`);
  const startTime = Date.now();
  try {
    await adapter.openNewChat(page);
    await page.waitForTimeout(adapter.config.readyDelayMs ?? 2000);

    const urlNow = page.url();
    if (/login|signin|signup|auth/i.test(urlNow)) {
      console.log(`⚠️ session 失效，停在登录页（${urlNow}），需重新登录后重跑`);
      await bm.close();
      return;
    }

    await adapter.sendPrompt(page, PROMPT);
    console.log(`✅ 提示词已发送：${PROMPT}`);

    const container = adapter.config.responseContainerSelector;
    if (container) {
      await page
        .waitForSelector(container, { timeout: COLLECT_MS })
        .catch(() => console.log(`⚠️ 未在窗口内等到回复容器`));
    }

    const deadline = startTime + COLLECT_MS;
    while (Date.now() < deadline) {
      const done = captured.length > 0 && captured.every((c) => c.finished || c.failed);
      if (done) break;
      await page.waitForTimeout(300);
    }
    await Promise.allSettled(pending);
  } catch (err: any) {
    console.log(`❌ 运行异常：${err?.message ?? String(err)}`);
  } finally {
    await bm.close().catch(() => {});
  }

  if (captured.length === 0) {
    console.log(`⚠️ 未捕获到 /backend-api/f/conversation 响应（可能 session 失效或路径漂移）`);
    return;
  }

  // 选最长的作为对话流
  captured.sort((a, b) => (b.bodyText?.length ?? 0) - (a.bodyText?.length ?? 0));
  const best = captured[0];
  console.log(`\n捕获到 ${captured.length} 个候选响应，最长 ${best.bodyText?.length ?? 0} 字节，用于分析`);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'chatgpt-raw-dump.txt'), best.bodyText ?? '', 'utf8');
  console.log(`全文已落盘：${path.join(OUT_DIR, 'chatgpt-raw-dump.txt')}`);

  analyzeConversation(best.bodyText ?? '');
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
