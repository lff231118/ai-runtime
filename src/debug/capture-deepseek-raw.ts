/**
 * 抓 deepseek /api/v0/chat/completion 真实报文 + 首帧/次帧字节级对比
 * ------------------------------------------------------------------
 * 背景：Phase 1 把 deepseek 翻 primary 后，双轨验证发现 netText 比 selText
 * 少**首字**（如 selText「白天的天空…」 vs netText「天的天空…」），
 * 其余逐字一致（相似度 0.996）。FINISHED 哨兵已修，这是**第二个** deepseek
 * 网络层瑕疵：首字截断。
 *
 * 排查方向（用户给的）：response.body() 是流关闭后拿完整缓冲体，不是逐字节读，
 * 大概率不是监听器时序问题。更可能是 parseSSE 对首帧/次帧处理不对称
 * （类似 gemini 长度行切分越界：首帧和后续帧结构不对称）。不要默认首帧=次帧。
 *
 * 本脚本（仿 capture-chatgpt-raw.ts）：
 *   1. response.body() 原始 Buffer + toString('utf8')（与生产一致）。
 *   2. 监听 /api/v0/chat/completion，收集真实 SSE 报文，落盘。
 *   3. 字节级对比：打印 body 前 400 字符原样 + 第一个/第二个 data 帧的
 *      RAW 行（含前导定界符）+ 各自解析出的 v 值，直接看「白」在原始流里
 *      到底有没有、是 parser 吞了还是流本身就没有。
 *   4. 直接用 parseProtocol(DEEPSEEK_PROTOCOL, body) 跑一遍，看 parser 输出
 *      首字是否为「天」（若 raw frame[0].v 是「白…」而 parser 输出是「天…」，
 *      则坐实 parser 首帧不对称；若 raw 本身 frame[0].v 就是「天…」，则流真缺）。
 *
 * 运行（headed，需已保存 deepseek 登录态）：
 *   cd /d d:\vscodeworkefile\workbuddy\ai-runtime
 *   set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
 *   node_modules\.bin\tsx.cmd src\debug\capture-deepseek-raw.ts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserManager, sessionPath } from '../browser/BrowserManager.js';
import { DeepSeekAdapter } from '../providers/deepseek.js';
import { DEEPSEEK_PROTOCOL } from '../network/protocols.js';
import { parseProtocol } from '../network/parsers.js';
import { getByPath } from '../network/jsonPath.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '../../data/protocol-probe');
const OUT_FILE = path.join(OUT_DIR, 'deepseek-raw-dump.txt');
const PROMPT = '用约 100 字说明为什么树叶在秋天会变黄。';
const COLLECT_MS = 45000;
const PATHNAME_RE = /^\/api\/v0\/chat\/completion/;

interface Captured {
  url: string;
  bodyText?: string;
  finished?: boolean;
  failed?: boolean;
  errorText?: string;
}

/** 把字符串按可见方式呈现（替换不可见字符为 ␣/⏎，便于看定界符） */
function vis(s: string): string {
  return s
    .replace(/\r/g, '⏎')
    .replace(/\n/g, '⏎')
    .replace(/\t/g, '␉')
    .replace(/ /g, '␣');
}

function analyzeDeepseek(body: string): void {
  const len = body.length;
  console.log(`\n──── 原始报文（前 400 字符，␣=空格 ⏎=换行）────`);
  console.log(vis(body.slice(0, 400)));
  console.log(`（总长 ${len} 字符）`);

  // 按行切，提取每个 data 帧的 RAW 行 + payload（slice(5).trim() 同 parseSSE）
  const frames: { raw: string; payload: string }[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    frames.push({ raw: line, payload });
  }
  console.log(`\n──── data 帧数：${frames.length} ────`);

  const showFrame = (idx: number) => {
    const f = frames[idx];
    if (!f) {
      console.log(`frame[${idx}]：不存在`);
      return;
    }
    console.log(`\n── frame[${idx}] RAW 行（含前导定界符）──`);
    console.log(JSON.stringify(f.raw));
    console.log(`── frame[${idx}] payload（slice(5).trim 后）──`);
    console.log(JSON.stringify(f.payload.slice(0, 80)));
    let json: any = null;
    try {
      json = JSON.parse(f.payload);
    } catch {
      console.log(`⚠️ frame[${idx}] payload 非 JSON`);
      return;
    }
    const v = getByPath(json, 'v');
    console.log(`── frame[${idx}] v 字段（getByPath('v')）──`);
    console.log(JSON.stringify(typeof v === 'string' ? v.slice(0, 40) : v));
  };
  showFrame(0);
  showFrame(1);
  showFrame(2);

  // 直接用生产 parser 跑，看输出首字
  const parsed = parseProtocol(DEEPSEEK_PROTOCOL, body);
  console.log(`\n──── parseProtocol(DEEPSEEK_PROTOCOL) 输出 ────`);
  console.log(`text 首 60 字：${JSON.stringify((parsed.text ?? '').slice(0, 60))}`);
  console.log(`complete=${parsed.complete}  parseError=${parsed.parseError?.message ?? '无'}`);

  // 结论判定
  const f0 = frames[0] ? (() => { try { return getByPath(JSON.parse(frames[0].payload), 'v'); } catch { return undefined; } })() : undefined;
  const f1 = frames[1] ? (() => { try { return getByPath(JSON.parse(frames[1].payload), 'v'); } catch { return undefined; } })() : undefined;
  console.log(`\n──── 初步结论 ────`);
  console.log(`frame[0].v 开头：${JSON.stringify(typeof f0 === 'string' ? f0.slice(0, 8) : f0)}`);
  console.log(`frame[1].v 开头：${JSON.stringify(typeof f1 === 'string' ? f1.slice(0, 8) : f1)}`);
  console.log(`parser 输出开头：${JSON.stringify((parsed.text ?? '').slice(0, 8))}`);
  if (typeof f0 === 'string' && f0.length > 0 && parsed.text && !parsed.text.startsWith(f0[0])) {
    console.log(`→ 原始流 frame[0].v 首字「${f0[0]}」存在，但 parser 输出不以它开头 → 坐实 parseSSE 首帧不对称吞字`);
  } else if (parsed.text && parsed.text.length > 0 && (typeof f0 !== 'string' || f0[0] !== parsed.text[0])) {
    console.log(`→ 原始流 frame[0].v 首字与 parser 输出首字不一致 → 需看 dump 细查（可能流本身缺首字或首帧非 content）`);
  } else {
    console.log(`→ 未检出明显首字丢失（可能与本次抓取内容无关，需对比 selText 复核）`);
  }
}

async function main(): Promise<void> {
  const adapter = new DeepSeekAdapter();
  const bm = new BrowserManager();
  await bm.launch({ headless: false, stealth: true });
  const ctx = await bm.newContext(sessionPath('deepseek'));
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

  console.log(`🚀 deepseek 抓包开始（headed，请勿操作窗口）`);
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
    console.log(`⚠️ 未捕获到 /api/v0/chat/completion 响应（可能 session 失效或路径漂移）`);
    return;
  }

  captured.sort((a, b) => (b.bodyText?.length ?? 0) - (a.bodyText?.length ?? 0));
  const best = captured[0];
  console.log(`\n捕获到 ${captured.length} 个候选响应，最长 ${best.bodyText?.length ?? 0} 字节，用于分析`);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, best.bodyText ?? '', 'utf8');
  console.log(`全文已落盘：${OUT_FILE}`);

  analyzeDeepseek(best.bodyText ?? '');
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
