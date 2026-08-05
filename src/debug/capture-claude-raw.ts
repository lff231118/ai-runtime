/**
 * 抓 claude /api/organizations/.../completion 真实报文原始字节 + CP1252 乱码根因定位
 * ------------------------------------------------------------------
 * 背景（2026-08-05）：claude 翻 primary 复测的 4 个样本（claude-emdash-{s1,s2,l1,l2}.json）
 * 中 netText 整体呈 CP1252 误解码（中文全乱码、em-dash 变为「â€"」）。
 * 已知两个解码点都干净：
 *   - ResponseListener.onResponse:66 是 `buf.toString('utf8')`（a498ed3 修复，primary/shadow 共用）
 *   - parsers.ts:151 `parseProtocol(body:string)` 无 Buffer、无二次编解码
 * 但文件 mtime（08-05 09:5x）晚于 a498ed3（08-04 11:08）→ 不是陈旧数据。
 * 矛盾：当前生产解码点都正确，post-fix 的 claude 文件却仍是 CP1252。
 *
 * 本脚本目标（Claude 与我一致同意：先抓原始字节，别再靠读代码猜）：
 *   1. 用 `resp.body()` 拿**原始 Buffer**（与生产 ResponseListener 同一来源，但本脚本独立解析，
 *      不经过生产管线 → 干净的 ground truth，可排除"管线后续又被二次编码"的干扰）。
 *   2. 判定 NET 层是否损坏：直接看「原始字节 → UTF-8 解读」后的文本是否含 â€ 类 mojibake
 *      （这个信号不会骗人；早期仅比对 em-dash 字节签名曾漏掉中文双重编码、误报"干净 UTF-8"，已修正）。
 *   3. 决定性对照（无需去掉代理，大陆也无法稳定去代理）：同一 run 内同时落盘 NET（resp.body / CDP）
 *      与 SEL（DOM 渲染文本 = fetch 层正确解码）。若 SEL 干净而 NET 乱 → 字节到达浏览器时干净、
 *      仅 CDP 解码损坏 → 指向「CDP 对 claude 缺 charset 的 SSE 默认按 Latin-1 解」。
 *      跨 provider 证据（deepseek/qwen/chatgpt 同代理同 CDP 却全干净）已更强地证伪「代理全局污染」。
 *   4. 关键预测：claude 的 completion 响应 Content-Type 应为 `text/event-stream` 且**缺 charset**
 *      （实测确实如此），这正触发 Chromium/CDP 对 text/* 默认按 Latin-1 解。
 *   5. 全文落盘 data/protocol-probe/claude-raw-dump.txt 供手动复核。
 *
 * ⚠️ 本脚本**不运行生产 ResponseListener**、**不写任何生产代码**，纯只读探针，
 *    因此即使当前代码路径其实干净，本脚本也不会改变任何产物——它只报告原始字节真相。
 *
 * 运行（headed，需已保存 claude 登录态）：
 *   cd /d d:\vscodeworkefile\workbuddy\ai-runtime
 *   set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
 *   set AIRUNTIME_PROXY=http://127.0.0.1:7897      ← 带代理跑（大陆必须走代理）
 *   node_modules\.bin\tsx.cmd src\debug\capture-claude-raw.ts
 *
 * 决定性对照（区分「代理损坏」vs「CDP charset 怪癖」，无需去掉代理）：
 *   同一 run 内同时落盘 NET（resp.body / CDP）与 SEL（DOM 渲染文本）。
 *   - 浏览器拿到干净字节 → SEL 恒为干净中文；仅 CDP resp.body() 损坏 → 指向
 *     「CDP 对 claude 缺 charset 的 SSE 默认按 Latin-1 解」，代理无关（已存 claude-emdash
 *     文件的 selTextFull 干净 / netTextFull 乱码 已印证此对照）。
 *   - 跨 provider 证据（deepseek/qwen/chatgpt 同代理同 CDP 路径却全干净）已更强地证伪
 *     「代理全局污染」，故不依赖去掉代理（大陆也无法稳定去代理）。
 *   - 关键预测：claude 的 completion 响应 Content-Type 应为 `text/event-stream` 且**缺 charset**
 *     （实测确实如此，见运行输出），这正触发 Chromium/CDP 对 text/* 默认按 Latin-1 解。
 *   注：早期尝试过 context.route + route.fetch 拿 fetch 层字节做对照，但 route.fetch 对 SSE
 *   流式响应在代理下超时、且会打断主抓取，故弃用——SEL(DOM) 已是等价且更稳的 fetch 层对照。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserManager, sessionPath } from '../browser/BrowserManager.js';
import { ClaudeAdapter } from '../providers/claude.js';
import { CLAUDE_PROTOCOL } from '../network/protocols.js';
import { parseProtocol } from '../network/parsers.js';
import { getByPath } from '../network/jsonPath.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '../../data/protocol-probe');
const OUT_FILE = path.join(OUT_DIR, 'claude-raw-dump.txt');
// ⚠️ 提示词必须由命令行参数提供，且每次验证必须用「不同的、从未用过」的提示词。
// 用户硬性要求（2026-08-05 重申）：禁止对同一提示词多次复用验证——同一 prompt 在同一
// session 反复发易触发风控/验证码，且验证分布单一不具代表性。
// 退役提示词（永不再用）：「请详细介绍一下中国明朝的历史……」（明朝历史）已在多轮验证中被
// 反复使用，违反上述规则，已永久弃用。
// 用法：tsx src/debug/capture-claude-raw.ts "你这次要用的、全新的提示词"
const PROMPT = (() => {
  const fromArg = process.argv[2];
  const fromEnv = process.env.AIRUNTIME_PROMPT;
  const p = (fromArg && fromArg.trim()) || (fromEnv && fromEnv.trim()) || '';
  if (!p) {
    console.error('❌ 必须提供提示词：tsx src/debug/capture-claude-raw.ts "你的提示词（每次用不同的、未用过的）"');
    process.exit(1);
  }
  return p;
})();
const COLLECT_MS = 60000;
const PATHNAME_RE = /^\/api\/organizations\/[^/]+\/chat_conversations\/[^/]+\/completion/;

/** CP1252 解码表（字节 → 字符），仅 0x80-0x9F 与 latin1 不同，其余按 latin1 身份映射 */
const CP1252_DECODE: Record<number, string> = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡',
  0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž',
  0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—',
  0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ',
};
/** CP1252 反向映射（字符 → 原始字节），用于把已存 mojibake 串还原为原始字节后再按 UTF-8 解读 */
const CP1252_ENCODE: Record<string, number> = Object.fromEntries(
  Object.entries(CP1252_DECODE).map(([b, ch]) => [ch, Number(b)]),
);

/** 把字节按 CP1252 解码为字符串（前向，用于"若把原始字节当 cp1252 读会看到什么"） */
function bytesToCp1252(buf: Buffer, start = 0, end = buf.length): string {
  let s = '';
  for (let i = start; i < end; i++) {
    const b = buf[i];
    s += CP1252_DECODE[b] ?? String.fromCharCode(b);
  }
  return s;
}

/** 把 mojibake 字符串（utf8 串被当 cp1252 读后产生）还原为原始字节，再按 UTF-8 解读得到干净文本 */
function reverseCp1252Mojibake(moji: string): string {
  const bytes: number[] = [];
  for (const ch of moji) {
    const code = ch.codePointAt(0)!;
    if (code <= 0xff) {
      bytes.push(code); // 普通 latin1 字符：字节即其低 8 位
    } else if (ch in CP1252_ENCODE) {
      bytes.push(CP1252_ENCODE[ch]); // € "" – — 等 CP1252 专属字符：还原成原始单字节
    } else {
      // 无法映射（理论上不应出现）：保留原字符 UTF-8 编码，避免丢失
      for (const bb of Buffer.from(ch, 'utf8')) bytes.push(bb);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** 统计 buffer 中某个字节序列（数组）出现次数 */
function countByteSeq(buf: Buffer, seq: number[]): number {
  let count = 0;
  for (let i = 0; i + seq.length <= buf.length; i++) {
    let ok = true;
    for (let j = 0; j < seq.length; j++) {
      if (buf[i + j] !== seq[j]) { ok = false; break; }
    }
    if (ok) count++;
  }
  return count;
}

interface Captured {
  url: string;
  rawBuf?: Buffer;
  bodyText?: string;
  contentType?: string;
  finished?: boolean;
  failed?: boolean;
  errorText?: string;
}

function analyzeClaude(
  rawBuf: Buffer,
  savedNetTextFull: string | null,
  selText: string | null = null,
  contentType: string | null = null,
): void {
  const utf8 = rawBuf.toString('utf8');
  const latin1 = rawBuf.toString('latin1'); // node latin1：0x80-0x9F 映射成 C1 控制符（非 cp1252 字形）
  const asCp1252 = bytesToCp1252(rawBuf); // 若把原始字节当 cp1252 读会看到什么

  // —— 决定性信号：原始字节经 UTF-8 解读后的文本是否含 mojibake（â€ 等）——
  // 注意：仅比对 em-dash 的字节签名不足以判定（中文双重编码签名会被漏掉，曾误报"干净 UTF-8"）。
  // 直接看「字节 → UTF-8 解读」产生的文本里是否出现 â€ 类 mojibake，这才反映 CDP resp.body() 实际拿到什么。
  const cleanEmDash = countByteSeq(rawBuf, [0xe2, 0x80, 0x94]); // — 的 UTF-8 字节（仅作信息参考）
  const mojiEmDash = countByteSeq(rawBuf, [0xc3, 0xa2, 0xe2, 0x82, 0xac, 0xe2, 0x80, 0x9c]); // â€" 的 UTF-8 字节（仅作信息参考）
  const utf8Mojibake = (utf8.match(/â€/g) || []).length; // UTF-8 解读后文本里的 mojibake 计数 = 不会骗人的信号
  const netHasMojibake = utf8Mojibake > 0;

  // 生产管线此刻会产出的净文本（与 ResponseListener 完全一致：utf8 + parseProtocol）
  const parsedUtf8 = parseProtocol(CLAUDE_PROTOCOL, utf8);
  const prodText = parsedUtf8.text ?? '';
  const prodMojibake = (prodText.match(/â€/g) || []).length; // 若 >0 说明生产此刻也会乱码

  console.log(`\n──── 原始字节判定（决定性）────`);
  console.log(`buffer 总字节数：${rawBuf.length}`);
  console.log(`  干净 UTF-8 的 em-dash 字节序列 E2 80 94 出现次数：${cleanEmDash}`);
  console.log(`  双重编码 mojibake「â€"」字节序列 C3 A2 E2 82 AC E2 80 9C 出现次数：${mojiEmDash}`);
  console.log(`  「字节 → UTF-8 解读」后文本含 â€ 类 mojibake 次数：${utf8Mojibake}`);
  if (netHasMojibake) {
    console.log(`→ 判定：原始字节经 UTF-8 解读即产生 mojibake（NET 层已损坏）。`);
    console.log(`  结合下方 SEL(DOM) 对照（浏览器干净）+ Content-Type 缺 charset，坐实`);
    console.log(`  「CDP/Chromium 对 claude 缺 charset 的 SSE 默认按 Latin-1 解」这一根因。`);
  } else {
    console.log(`→ 判定：原始字节经 UTF-8 解读为干净文本（本轮 NET 未复现乱码）。`);
  }

  // —— 整体中文区字节分布：UTF-8 中文字符均为 3 字节 (E0-EF 开头)；C1 控制符 (80-9F) 出现 = 疑似误码 ——
  let cjk = 0;
  let c1ctrl = 0;
  for (let i = 0; i < rawBuf.length; i++) {
    const b = rawBuf[i];
    if (b >= 0xe0 && b <= 0xef) cjk++;
    if (b >= 0x80 && b <= 0x9f) c1ctrl++;
  }
  console.log(`\n──── 字节级分布 ────`);
  console.log(`  UTF-8 中文 3 字节首部 (E0-EF) 计数：${cjk}（越多越说明 wire 是正常 UTF-8 中文）`);
  console.log(`  C1 控制区 (80-9F) 裸字节计数：${c1ctrl}（UTF-8 中文里此区间只应作为多字节续字节出现，裸露=误码信号）`);

  // —— 生产此刻会产出的净文本 vs 已存乱码文件，片段比对 ——
  console.log(`\n──── 生产此刻 parseProtocol(utf8).text 片段 ────`);
  console.log(`  prodText 长度=${prodText.length}  含 â€ 次数=${prodMojibake}`);
  console.log(`  前 80 字：${JSON.stringify(prodText.slice(0, 80))}`);

  if (savedNetTextFull) {
    const recovered = reverseCp1252Mojibake(savedNetTextFull);
    console.log(`\n──── 已存 claude-emdash netTextFull 反向映射还原 ────`);
    console.log(`  saved 长度=${savedNetTextFull.length}  还原后长度=${recovered.length}`);
    console.log(`  saved 前 80 字：${JSON.stringify(savedNetTextFull.slice(0, 80))}`);
    console.log(`  recovered 前 80 字：${JSON.stringify(recovered.slice(0, 80))}`);
    // 关键比对：recovered（从乱码还原）vs prodText（从原始字节 utf8 解析）是否一致。
    // 注意：saved 文件来自历史验证（不同提示词），prodText 来自本次运行（新提示词），
    // 二者 prompt 不同 → 基本不可能 same；此比对仅作 sanity check，不据此下"wire 干净"结论。
    const same = recovered.slice(0, 200) === prodText.slice(0, 200);
    console.log(`  recovered 前 200 字 === prodText 前 200 字？ ${same}（prompt 不同，false 属预期）`);
  } else {
    console.log(`\n（未提供已存 netTextFull，跳过反向映射比对）`);
  }

  // —— 结构层复核：SSE 帧里 delta.text 取到的首块是否为干净中文 ——
  const lines = utf8.split(/\r?\n/);
  const chunks: any[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try { chunks.push(JSON.parse(payload)); } catch { /* ignore */ }
  }
  console.log(`\n──── SSE delta.text 抽样 ────`);
  console.log(`  data JSON 块数：${chunks.length}`);
  const sample = chunks
    .map((c) => getByPath(c, 'delta.text'))
    .filter((x): x is string => typeof x === 'string' && x.length > 0)
    .slice(0, 3);
  sample.forEach((s, i) => console.log(`  delta.text[${i}] 前 40 字：${JSON.stringify(s.slice(0, 40))}`));
  if (sample.length === 0) console.log(`  ⚠️ 未取到任何 delta.text，需手动看 dump（可能 contentGuard 过滤或字段漂移）`);

  console.log(`\n（cp1252 视角全文已落盘，可 grep "â€" / "ç" 看分布）`);

  // —— SEL（DOM）对照：浏览器实际渲染是否干净 ——
  // SEL 来自页面 DOM（浏览器用正确方式解码了 SSE），即「fetch 层」文本；NET 来自 CDP resp.body()。
  // 二者同 run、同响应、同代理：若 SEL 干净而 NET 乱 → 字节到达浏览器时是干净的，仅 CDP 解码损坏。
  console.log(`\n──── SEL（DOM 渲染文本 / fetch 层）对照 ────`);
  if (selText) {
    const selMoji = (selText.match(/â€/g) || []).length;
    const selCJK = /[一-鿿]/.test(selText);
    console.log(`  selText len=${selText.length}  â€次数=${selMoji}  含中文=${selCJK}`);
    const netMoji = (utf8.match(/â€/g) || []).length;
    if (selMoji === 0 && selCJK && netMoji > 0) {
      console.log(`→ 决定性结论：浏览器 fetch 层字节干净（SEL 干净中文）、CDP resp.body() 乱码（NET），`);
      console.log(`  且二者同走同一代理。坐实「CDP/Chromium 对 claude 缺 charset 的 SSE 默认按 Latin-1/CP1252 解」`);
      console.log(`  的污染，代理假说被排除（encoding.ts 的 reverse-map 即针对此根因的恢复，为正解而非 workaround）。`);
    } else if (selMoji > 0) {
      console.log(`→ SEL 也乱码：说明字节在到达浏览器渲染前已损坏（与跨 provider 证据矛盾，需复核）。`);
    } else {
      console.log(`→ SEL 干净：浏览器拿到的是干净字节，与 NET 对照可证 CDP 解码污染。`);
    }
  } else {
    console.log(`  （本次未抓到 selText；DOM 选择器可能漂移，需重跑 inspect 刷新 responseContainerSelector）`);
  }

  // —— Content-Type 头（关键预测：claude SSE 缺 charset → CDP 默认按 Latin-1 解）——
  console.log(`\n──── Content-Type 响应头（关键预测）────`);
  console.log(`  claude SSE response Content-Type = ${contentType ?? '(未捕获)'}`);
  if (contentType) {
    const hasCharset = /charset=/i.test(contentType);
    if (hasCharset) {
      console.log(`  含 charset 声明：${contentType.match(/charset=[^;]+/i)?.[0] ?? ''}`);
    } else {
      console.log(`  ⚠️ 缺 charset（无 charset 时 Chromium/CDP 对 text/* 默认按 Latin-1/CP1252 解 → 乱码的根因预测成立）`);
    }
  }

  void latin1; // 保留供人工复核
  void asCp1252;
}

async function main(): Promise<void> {
  const adapter = new ClaudeAdapter();
  const bm = new BrowserManager();
  await bm.launch({ headless: false, stealth: true });
  const ctx = await bm.newContext(sessionPath('claude'));
  const page = await ctx.newPage();

  // 读已存 claude-emdash 文件（取最长的 l1/l2 之一做反向映射比对）
  let savedNetTextFull: string | null = null;
  for (const f of ['claude-emdash-l1.json', 'claude-emdash-l2.json', 'claude-emdash-s1.json', 'claude-emdash-s2.json']) {
    try {
      const arr = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../data', f), 'utf8'));
      const item = Array.isArray(arr) ? arr[0] : arr;
      if (item && typeof item.netTextFull === 'string') { savedNetTextFull = item.netTextFull; break; }
    } catch { /* 文件不存在则跳过 */ }
  }

  const captured: Captured[] = [];
  const pending: Promise<void>[] = [];
  page.on('response', (resp) => {
    if (resp.request().method() !== 'POST') return;
    let pathname = '';
    try { pathname = new URL(resp.url()).pathname; } catch { return; }
    if (!PATHNAME_RE.test(pathname)) return;

    const info: Captured = { url: resp.url() };
    const ct = resp.headers()['content-type'];
    if (ct) info.contentType = ct;
    captured.push(info);
    pending.push(
      resp
        .body()
        .then((buf) => {
          info.rawBuf = buf ?? Buffer.alloc(0);
          info.bodyText = (buf ?? Buffer.alloc(0)).toString('utf8');
          info.finished = true;
        })
        .catch((e: any) => {
          info.errorText = e?.message ?? String(e);
          info.failed = true;
        }),
    );
  });

  console.log(`🚀 claude 抓包开始（headed，请勿操作窗口）`);
  const startTime = Date.now();
  let selText: string | null = null;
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

    // —— 抓 DOM 文本（selText）：浏览器实际渲染 = fetch 层正确解码；与 NET(CDP) 对照 ——
    // 必须在浏览器关闭前执行。先等容器稳定渲染（长回复流式输出，给足时间），失败则兜底抓 body.innerText。
    if (container) {
      await page.waitForSelector(container, { timeout: 30000 }).catch(() => {});
    }
    await page.waitForTimeout(2000);
    try {
      selText = await adapter.extractResponse(page);
    } catch {
      // 兜底：提取页面可见文本（含少量 chrome，但对"是否乱码"判定足够）
      try {
        selText = await page.evaluate(() => document.body.innerText);
      } catch { /* 浏览器已关闭等，忽略 */ }
    }
  } catch (err: any) {
    console.log(`❌ 运行异常：${err?.message ?? String(err)}`);
  } finally {
    await bm.close().catch(() => {});
  }

  if (captured.length === 0) {
    console.log(`⚠️ 未捕获到 claude completion 响应（可能 session 失效或路径漂移）`);
    return;
  }

  captured.sort((a, b) => (b.rawBuf?.length ?? 0) - (a.rawBuf?.length ?? 0));
  const best = captured[0];
  console.log(`\n捕获到 ${captured.length} 个候选响应，最长 ${best.rawBuf?.length ?? 0} 字节，用于分析`);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, best.bodyText ?? '', 'utf8');
  console.log(`NET（resp.body，CDP 抓包）全文已落盘：${OUT_FILE}`);

  if (selText) {
    const selFile = path.join(OUT_DIR, 'claude-raw-selText.txt');
    fs.writeFileSync(selFile, selText, 'utf8');
    console.log(`SEL（DOM 渲染文本）已落盘：${selFile}  (len=${selText.length}, â€次数=${(selText.match(/â€/g) || []).length})`);
  }

  if (best.rawBuf) analyzeClaude(best.rawBuf, savedNetTextFull, selText, best.contentType ?? null);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
