/**
 * Step 0 协议侦察 —— 网络层监听方案改动提案 v2
 *
 * 目的：在「已保存登录态」下，对每个 Provider 自动发起一次对话，
 * 用 CDP Network 域抓取真实流量，产出：
 *   - 对话接口 URL（endpointPattern）
 *   - 传输类型：http-sse / http-json / websocket
 *   - 响应体是否加密（乱码判定）
 *   - 结束标记（[DONE] / finish / message_stop ...）
 *   - chunkMode 初判（delta 增量 vs cumulative 累积全文）
 *   - 首块结构 vs 后续块差异
 *
 * 复用已存的 data/sessions/{provider}.json，无需用户重新登录。
 * claude / chatgpt 在 headless 下会被降级，强制 headed；其余 headless。
 *
 * 捕获策略（v3，经 verify-response-text.ts 实测归因后降级）：
 *   用 Playwright 原生 page.on('response') + response.text()。
 *
 *   历史误判纠正：早期版本用页面内 fetch/XHR monkey-patch，因 xhr.open() 拿到的是
 *   相对 URL（'/api/v2/...'）被当作 map key，node 侧却用绝对 URL 查表 → 必然 miss。
 *   这是自造的 bug，不是机制限制。据此推出的「XHR 单一 ReadableStream 被页面消费
 *   导致拿不到 body」结论【不成立】，已被实测推翻：
 *     - deepseek /api/v0/chat/completion  resourceType=xhr  + text/event-stream
 *       → response.text() 完整返回 2070 字节，与裸 CDP getResponseBody 完全一致
 *     - qwen /api/v2/chat/completions     resourceType=fetch + text/event-stream
 *       → response.text() 完整返回 10850 字节，与裸 CDP 完全一致
 *   response.text() 底层同样调用 CDP Network.getResponseBody，从浏览器网络缓存取数，
 *   不依赖页面 JS 是否消费过 stream，对 fetch / xhr 一视同仁。
 *
 *   相比裸 CDP 的优势：无需管理 CDPSession 生命周期；Playwright 自己处理 body 解码
 *   （裸 CDP 需自行处理 latin1/utf8 歧义，claude 曾因此乱码）；API 跨版本稳定。
 *
 *   已知约束：response.text() 要等流关闭才 resolve（本脚本只取完整体，可接受）；
 *   必须在 response 事件里立刻发起读取，若期间发生导航则 body 丢失
 *   （"Response body is not available for a response that was navigated away from"）。
 *
 * 运行：npx tsx src/debug/probe-protocol.ts [--provider claude]
 */
import { Page } from 'playwright';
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
// 允许用 PROBE_HEADLESS=1 强制全部 headless（协议侦察只需网络流量、无需界面渲染时使用）
const forceHeaded = process.env.PROBE_HEADLESS ? new Set<string>() : FORCE_HEADED;
const PROMPT = '用一句话介绍北京';
/**
 * 答案特征：回答里必然出现的实体词（与 PROMPT 配套，换 PROMPT 时同步改）。
 *
 * 这是识别「哪个响应才是对话流」最强的判据 —— 强于 content-type / URL 关键词 / body 体量。
 * 起因（gemini 实测）：Google 把 `/_/BardChatUi/data/*` 当 RPC 总线复用，同一次对话里
 * 38 个 POST 的 mime 全是 application/json，纯靠体量排序会选中 5080 字节的「模型列表」
 * (batchexecute?rpcids=otAQ7b)，而真正的对话流是另一个 pathname 的 StreamGenerate(7656B)。
 * 只有「响应里有没有答案文本」能一锤定音。
 */
const ANSWER_HINT = /北京|Beijing/;
const COLLECT_MS = 45000; // 发消息后最长收集窗口

const STATIC = /\.(js|css|png|svg|woff2?|gif|ico|jpg|jpeg|webp|mp4|map)(\?|$)/i;

interface ReqInfo {
  url: string;
  method: string;
  /** 'fetch' | 'xhr' | ... —— 记录实际请求通道，供方案设计参考 */
  resourceType?: string;
  postData?: string;
  status?: number;
  mimeType?: string;
  headers?: Record<string, string>;
  bodyText?: string;
  finished?: boolean;
  failed?: boolean;
  errorText?: string;
}

interface ProbeResult {
  provider: string;
  endpointUrl: string | null;
  /** 生产匹配应基于此，而非整串 URL 全等 */
  endpointPathname: string | null;
  /** 实际请求通道：fetch / xhr */
  resourceType: string | null;
  transport: 'http-sse' | 'http-json' | 'websocket' | 'unknown';
  encrypted: boolean;
  endMarker: string | null;
  chunkMode: 'delta' | 'cumulative' | 'unknown';
  firstChunkDiffers: boolean;
  wsUrls: string[];
  sample: string;
  notes: string[];
}

async function probeOne(provider: string, adapter: ProviderAdapter): Promise<ProbeResult> {
  const headless = !forceHeaded.has(provider);
  const bm = new BrowserManager();
  await bm.launch({ headless, stealth: true });
  const ctx = await bm.newContext(sessionPath(provider));

  const page = await ctx.newPage();

  // 注意：'websocket' 是 Page 事件，不是 BrowserContext 事件（早期版本挂错了对象，
  // 导致 WS 探测长期静默失效——这也是「WS Provider 暂缓」判断需要复核的原因之一）
  const wsUrls = new Set<string>();
  page.on('websocket', (ws) => wsUrls.add(ws.url()));

  // Playwright 原生响应监听：对 fetch / xhr 一视同仁
  const reqs: ReqInfo[] = [];
  const pendingBodies: Promise<void>[] = [];
  page.on('response', (resp) => {
    const req = resp.request();
    if (req.method() !== 'POST') return;
    const url = resp.url();
    if (STATIC.test(url)) return;

    const info: ReqInfo = {
      url,
      method: req.method(),
      resourceType: req.resourceType(),
      status: resp.status(),
      mimeType: (resp.headers()['content-type'] ?? '').split(';')[0].trim(),
      headers: resp.headers(),
    };
    try {
      info.postData = req.postData() ?? undefined;
    } catch {
      /* 超大 body 可能取不到 */
    }
    reqs.push(info);

    // 必须在事件里立刻发起读取（导航后 body 会丢），结果稍后统一 await
    pendingBodies.push(
      resp
        .text()
        .then((t) => {
          info.bodyText = t;
          info.finished = true;
        })
        .catch((e: any) => {
          info.errorText = e?.message ?? String(e);
          info.failed = true;
        }),
    );
  });

  const notes: string[] = [];
  const startTime = Date.now();
  try {
    await adapter.openNewChat(page);
    await page.waitForTimeout(adapter.config.readyDelayMs ?? 2000);

    // 发送前确认不在登录页（session 失效则跳过）
    const urlNow = page.url();
    if (/login|signin|signup|auth/i.test(urlNow)) {
      notes.push(`⚠️ session 失效，停在登录页（${urlNow}），需重新登录后重跑`);
      await bm.close();
      return blankResult(provider, wsUrls, notes);
    }

    await adapter.sendPrompt(page, PROMPT);
    notes.push('✅ 提示词已发送');

    // 等回复容器出现（借用现有选择器）
    const container = adapter.config.responseContainerSelector;
    if (container) {
      await page
        .waitForSelector(container, { timeout: COLLECT_MS })
        .catch(() => notes.push('⚠️ 未在窗口内等到回复容器（可能流较慢或选择器漂移）'));
    }

    // 收尾窗口：等所有 body 读取 settle（response.text() 要等流 close 才 resolve），
    // 或到达收集窗口上限
    const deadline = startTime + COLLECT_MS;
    while (Date.now() < deadline) {
      const done = reqs.every((r) => r.finished || r.failed);
      if (done && reqs.length > 0) break;
      await page.waitForTimeout(300);
    }
    await Promise.allSettled(pendingBodies);
  } catch (err: any) {
    notes.push(`❌ 运行异常：${err?.message ?? String(err)}`);
  } finally {
    await bm.close().catch(() => {});
  }

  // ===== 选 endpoint 候选（优先有 body 的）=====
  const scoreOf = (c: ReqInfo) => {
    const ct = (c.mimeType ?? '').toLowerCase();
    let s = 0;
    if (/event-stream|ndjson/.test(ct)) s += 10;
    if (/json|text\/plain|octet/.test(ct)) s += 5;
    if (/chat|conversation|completion|generate|message|batchexecute/.test(c.url)) s += 3;
    if (c.bodyText && c.bodyText.length > 0) s += 20;
    // 决定性判据：响应体里出现答案实体词 —— 压倒其它所有信号。
    // 见 ANSWER_HINT 注释：gemini 同 mime 同前缀的 RPC 有 38 个，只有这一条能选对。
    if (c.bodyText && ANSWER_HINT.test(c.bodyText)) s += 100;
    // body 体量加权：同一 endpoint 常被调用多次（心跳 / 占位 / 真正的对话流），
    // pathname 与 content-type 完全相同，仅靠上面几项 score 会打平，稳定排序取到第一个占位响应。
    // gemini batchexecute 实测：占位 139 字节 vs 真正回答 5080 字节。
    const len = c.bodyText?.length ?? 0;
    if (len > 0) s += Math.min(15, Math.log10(len) * 4);
    return s;
  };
  const posts = reqs.filter((c) => (c.status ?? 0) >= 200 && (c.status ?? 0) < 400);
  if (posts.length === 0) {
    notes.push('⚠️ 未捕获到任何 POST 对话响应（可能走 WS，或请求被合并）');
    return { ...blankResult(provider, wsUrls, notes), wsUrls: [...wsUrls] };
  }
  posts.sort((a, b) => scoreOf(b) - scoreOf(a));
  const endpoint = posts[0];
  notes.push(
    `候选 POST ${posts.length} 个，选用：${endpoint.url} (mime=${endpoint.mimeType ?? 'n/a'} status=${endpoint.status ?? 'n/a'} resourceType=${endpoint.resourceType ?? '?'})`,
  );
  notes.push(
    `Top 候选：${posts
      .slice(0, 4)
      .map((p) => `${String(p.url).slice(0, 46)}[ct=${p.mimeType ?? '?'},len=${p.bodyText?.length ?? 0}]`)
      .join(' | ')}`,
  );
  notes.push(`实际请求通道 resourceType：${endpoint.resourceType ?? '未知'}`);
  notes.push(`endpoint pathname（生产匹配应基于此，勿用整串全等）：${safePathname(endpoint.url)}`);

  // PROBE_DUMP_ALL=1：把所有候选连同 rpcid / body 全量落盘。
  // 用于 gemini 这类「同一 pathname 复用为 RPC 总线」的站点——各次调用 pathname 与
  // content-type 完全相同，只有 query 里的 rpcids 区分用途（对话 / 模型列表 / 埋点），
  // 光靠 content-type + 体量排序无法定位真正的对话响应。
  if (process.env.PROBE_DUMP_ALL === '1') {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const dump = posts.map((c, i) => {
      let rpcids = '';
      try {
        rpcids = new URL(c.url).searchParams.get('rpcids') ?? '';
      } catch {
        /* 非法 URL 忽略 */
      }
      return {
        idx: i,
        score: scoreOf(c),
        rpcids,
        url: c.url,
        pathname: safePathname(c.url),
        resourceType: c.resourceType,
        mimeType: c.mimeType,
        bodyLen: c.bodyText?.length ?? 0,
        // 判断该响应是否承载了本轮提问的回答
        containsPrompt: (c.bodyText ?? '').includes(PROMPT),
        containsAnswerHint: ANSWER_HINT.test(c.bodyText ?? ''),
        postDataHead: (c.postData ?? '').slice(0, 600),
        bodyHead: (c.bodyText ?? '').slice(0, 1200),
      };
    });
    fs.writeFileSync(
      path.join(OUT_DIR, `${provider}-all-candidates.json`),
      JSON.stringify(dump, null, 2),
      'utf8',
    );
    // 命中答案特征的候选额外存一份「完整 body」：bodyHead 只有 1200 字符，
    // 判定 chunkMode（delta vs cumulative）必须看完整流，截断版会得出错误结论。
    posts.forEach((c, i) => {
      if (!ANSWER_HINT.test(c.bodyText ?? '')) return;
      fs.writeFileSync(
        path.join(OUT_DIR, `${provider}-answer-raw-${i}.txt`),
        c.bodyText ?? '',
        'utf8',
      );
    });
    const hits = dump.filter((d) => d.containsAnswerHint || d.containsPrompt);
    notes.push(
      `[DUMP_ALL] 已落盘 ${dump.length} 个候选 → ${provider}-all-candidates.json；` +
        `含答案特征的候选：${hits.length ? hits.map((h) => `#${h.idx}(rpcids=${h.rpcids || '-'},len=${h.bodyLen})`).join(' ') : '无'}`,
    );
  }

  // 请求体（验证提案里「prompt 子串匹配」的可用性）
  const postData = endpoint.postData ?? '';
  notes.push(
    `prompt 子串出现在请求体：${postData.includes(PROMPT) ? 'YES（子串匹配可用）' : 'NO（改用 窗口+URL+POST 取首个）'}`,
  );

  const decoded = endpoint.bodyText ?? '';
  const sample = decoded.slice(0, 2000);
  const got = reqs.filter((c) => c.bodyText && c.bodyText.length > 0);
  notes.push(
    `response.text() 拿到 body 的请求数：${got.length}；样例：${got
      .slice(0, 5)
      .map((c) => `${String(c.url).slice(0, 40)}=${c.bodyText!.length}`)
      .join(' | ')}`,
  );
  notes.push(
    `endpoint 捕获详情：status=${endpoint.status ?? '?'} | mime=${endpoint.mimeType ?? '?'} | bodyLen=${endpoint.bodyText?.length ?? 0} | finished=${endpoint.finished ?? '-'} | err=${endpoint.errorText ?? '-'}`,
  );

  const ct = (endpoint.mimeType ?? '').toLowerCase();
  const transport =
    /event-stream|ndjson/.test(ct)
      ? 'http-sse'
      : decoded.trim().startsWith('{') ||
          decoded.includes('"choices"') ||
          /json|text\/plain|octet/.test(ct)
        ? 'http-json'
        : 'unknown';

  // 实测坑：部分 Provider 在正文之外还会往同一 content 字段推「思维链/推理摘要」，
  // 生产 parser 必须按阶段字段过滤，否则思维链会被拼进正文
  if (/"phase"\s*:/.test(decoded)) {
    const phases = [...new Set([...decoded.matchAll(/"phase"\s*:\s*"([^"]+)"/g)].map((m) => m[1]))];
    notes.push(
      `⚠️ 检测到 phase 字段（取值：${phases.join(' / ')}）—— 正文需按 phase==='answer' 过滤，否则会混入思维链`,
    );
  }
  if (/thinking|reasoning_content|reasoning_tokens/.test(decoded)) {
    notes.push('⚠️ 响应含 thinking/reasoning 相关字段，parser 需显式排除推理内容');
  }
  // Google batchexecute 私有分块格式：`)]}'` 防 JSON 劫持前缀 + 十进制长度行 + 嵌套 JSON 数组，
  // 且正文被二次序列化（数组元素里又是一个 JSON 字符串）。既非标准 SSE 也非单体 JSON。
  if (decoded.startsWith(")]}'")) {
    notes.push(
      '⚠️ Google batchexecute 私有分块格式：`)]}\'` 前缀 + 长度行 + 嵌套数组，正文二次序列化。' +
        '通用 SSE/JSON parser 无法直接处理，需专用 parser（见提案 §5 gemini 行）',
    );
  }

  const encrypted = isLikelyEncrypted(decoded);
  const endMarker = detectEndMarker(decoded);
  const { chunkMode, firstChunkDiffers } = detectChunkMode(decoded);
  if (!decoded) {
    notes.push('⚠️ CDP 仍未捕获到响应体（可能走 WS，或 getResponseBody 受限）');
  } else {
    notes.push(`响应体字节：${decoded.length}（${endpoint.finished ? '已结束' : '进行中/未全'}）`);
    notes.push(`content-type: ${endpoint.mimeType ?? 'n/a'} | status: ${endpoint.status ?? 'n/a'}`);
  }

  const result: ProbeResult = {
    provider,
    endpointUrl: endpoint.url,
    endpointPathname: safePathname(endpoint.url),
    resourceType: endpoint.resourceType ?? null,
    transport,
    encrypted,
    endMarker,
    chunkMode,
    firstChunkDiffers,
    wsUrls: [...wsUrls],
    sample,
    notes,
  };

  // 落盘
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, `${provider}.json`), JSON.stringify(result, null, 2), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, `${provider}.txt`), renderText(result), 'utf8');
  return result;
}

function blankResult(provider: string, wsUrls: Set<string>, notes: string[]): ProbeResult {
  return {
    provider,
    endpointUrl: null,
    endpointPathname: null,
    resourceType: null,
    transport: wsUrls.size ? 'websocket' : 'unknown',
    encrypted: false,
    endMarker: null,
    chunkMode: 'unknown',
    firstChunkDiffers: false,
    wsUrls: [...wsUrls],
    sample: '',
    notes,
  };
}

/**
 * 取 URL 的 pathname —— 生产环境 endpoint 匹配必须基于 pathname 前缀/后缀或正则，
 * 不能对整串 URL 做全等比对，因为各家 URL 都带动态段：
 *   qwen   /api/v2/chat/completions?chat_id=<uuid>
 *   claude /api/organizations/<org_uuid>/chat_conversations/<conv_uuid>/completion
 */
function safePathname(u: string): string {
  try {
    return new URL(u).pathname;
  } catch {
    return u;
  }
}

function isLikelyEncrypted(s: string): boolean {
  if (!s) return false;
  const head = s.slice(0, 500);
  let printable = 0;
  for (const ch of head) {
    const c = ch.codePointAt(0)!;
    if (c === 10 || c === 13 || c === 9 || (c >= 32 && c < 127) || c > 0x4e00) printable++;
  }
  return printable / head.length < 0.6;
}

function detectEndMarker(s: string): string | null {
  // 按「越具体越优先」排列；后几项为实测补充
  //   deepseek → event: close        qwen → "phase":"answer" 且 "status":"finished"
  // 用正则以容忍空格/大小写差异（qwen 是小写带空格，deepseek patch 是大写无空格）
  const markers: Array<[string, RegExp]> = [
    ['[DONE]', /\[DONE\]/],
    ['message_stop', /message_stop/],
    ['content_block_stop', /content_block_stop/],
    ['event: close', /^event:\s*close/m],
    ['event: done', /^event:\s*done/m],
    ['status=FINISHED', /"(?:quasi_)?status"\s*:\s*"FINISHED"/],
    ['phase=answer + status=finished', /"phase"\s*:\s*"answer"[^}]*"status"\s*:\s*"finished"/i],
    ['status=finished', /"status"\s*:\s*"finished"/i],
    ['finish_reason', /"finish_reason"\s*:\s*"\w+"/],
    ['done=true', /"done"\s*:\s*true/],
    ['is_final=true', /"is_final"\s*:\s*true/],
  ];
  for (const [label, re] of markers) if (re.test(s)) return label;
  return null;
}

/** 从 SSE 文本解析各 chunk 的 JSON，推断 delta / cumulative */
function detectChunkMode(
  s: string,
): { chunkMode: 'delta' | 'cumulative' | 'unknown'; firstChunkDiffers: boolean } {
  // Google（gemini StreamGenerate）私有分块：`)]}'` 前缀 + 「长度行 + JSON 行」交替，
  // 没有 SSE 的 data: 前缀，走下面的 SSE 解析必然得到 unknown。
  if (s.startsWith(")]}'")) return detectGoogleChunkMode(s);

  const lines = s
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('data:'));
  if (lines.length < 2) return { chunkMode: 'unknown', firstChunkDiffers: false };
  const parsed: any[] = [];
  for (const l of lines) {
    const raw = l.slice(5).trim();
    if (!raw || raw === '[DONE]') continue;
    try {
      parsed.push(JSON.parse(raw));
    } catch {
      /* 非 JSON 行忽略 */
    }
  }
  if (parsed.length < 2) return { chunkMode: 'unknown', firstChunkDiffers: false };

  const extract = (o: any): string => {
    if (typeof o === 'string') return o;
    // qwen：thinking_summary 阶段也会写 delta.content，必须按 phase 过滤，
    // 否则思维链会被拼进正文（实测坑）
    const d = o?.choices?.[0]?.delta;
    if (d?.content != null) {
      if (d.phase != null && d.phase !== 'answer') return '';
      return String(d.content);
    }
    if (o?.choices?.[0]?.message?.content != null) return String(o.choices[0].message.content);
    if (o?.delta?.text != null) return String(o.delta.text); // anthropic content_block_delta
    if (o?.delta?.content != null) return String(o.delta.content);
    if (o?.message?.content != null) return String(o.message.content);
    // deepseek JSON-patch 片段：{"v":"是"} / {"p":"...","o":"APPEND","v":"是"}
    if (typeof o?.v === 'string') return o.v;
    if (o?.content != null) return String(o.content);
    return '';
  };

  // 只保留真正带正文的 chunk 参与 delta/cumulative 判定，避免被空首块干扰
  const texts = parsed.map(extract);
  const nonEmptyIdx = texts.map((t, i) => (t ? i : -1)).filter((i) => i >= 0);
  if (nonEmptyIdx.length < 2) return { chunkMode: 'unknown', firstChunkDiffers: texts[0] === '' };
  const firstIsEmpty = nonEmptyIdx[0] !== 0;
  const first = texts[nonEmptyIdx[0]];
  const second = texts[nonEmptyIdx[1]];
  if (first && second.startsWith(first) && second.length > first.length)
    return { chunkMode: 'cumulative', firstChunkDiffers: firstIsEmpty };
  return { chunkMode: 'delta', firstChunkDiffers: firstIsEmpty };
}

/**
 * Google StreamGenerate 私有分块格式的 chunkMode 判定。
 *
 * 报文形态：`)]}'` + 「十进制长度行 + JSON 数组行」反复交替。正文被二次序列化
 * （外层数组里塞的是 JSON 字符串），所以直接 JSON.parse 拿不到文本，用正则取中文串更稳。
 *
 * 实测结论（2026-08-03，gemini）：**cumulative**。
 *   块1="北京是" → 块2="北京是中华人民共和国的首都，是一座兼具…" → 块3=完整句 → 块4/5 重复完整句。
 * 每块都是从头开始的全量文本。若误判为 delta 拼接，会得到严重重复的垃圾输出。
 */
function detectGoogleChunkMode(s: string): {
  chunkMode: 'delta' | 'cumulative' | 'unknown';
  firstChunkDiffers: boolean;
} {
  const lines = s.split('\n');
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\d+$/.test(lines[i].trim()) && lines[i + 1]) {
      blocks.push(lines[i + 1]);
      i++;
    }
  }
  // 每块取最长的中文串作为该块的正文快照
  const texts = blocks.map((b) => {
    const cands = [...b.matchAll(/\\"([\u4e00-\u9fa5][^\\"]{2,})\\"/g)].map((m) => m[1]);
    return cands.sort((a, b2) => b2.length - a.length)[0] ?? '';
  });
  const nonEmptyIdx = texts.map((t, i) => (t ? i : -1)).filter((i) => i >= 0);
  if (nonEmptyIdx.length < 2) return { chunkMode: 'unknown', firstChunkDiffers: false };
  const firstIsEmpty = nonEmptyIdx[0] !== 0;
  const first = texts[nonEmptyIdx[0]];
  const second = texts[nonEmptyIdx[1]];
  if (second.startsWith(first) && second.length > first.length)
    return { chunkMode: 'cumulative', firstChunkDiffers: firstIsEmpty };
  return { chunkMode: 'delta', firstChunkDiffers: firstIsEmpty };
}

function renderText(r: ProbeResult): string {
  const lines = [
    `===== ${r.provider} 协议侦察 =====`,
    `endpoint: ${r.endpointUrl ?? '(无)'}`,
    `pathname(用于匹配): ${r.endpointPathname ?? '(无)'}`,
    `resourceType: ${r.resourceType ?? '(未知)'}`,
    `transport: ${r.transport}`,
    `encrypted: ${r.encrypted}`,
    `endMarker: ${r.endMarker ?? '(未识别)'}`,
    `chunkMode: ${r.chunkMode}`,
    `firstChunkDiffers: ${r.firstChunkDiffers}`,
    `websocket: ${r.wsUrls.length ? r.wsUrls.join(', ') : '(无)'}`,
    '',
    '--- notes ---',
    ...r.notes,
    '',
    '--- sample (前 2000 字符) ---',
    r.sample || '(空)',
  ];
  return lines.join('\n');
}

async function main() {
  // 兼容 --provider=claude 与 --provider claude 两种写法
  const eqIdx = process.argv.find((a) => a.startsWith('--provider='));
  const spIdx = process.argv.indexOf('--provider');
  const only =
    (eqIdx?.split('=')[1]) ?? (spIdx >= 0 ? process.argv[spIdx + 1] : undefined);
  const providers = only ? [only] : Object.keys(ADAPTERS);

  console.log(`\n🚀 Step 0 协议侦察开始，目标：${providers.join(', ')}`);
  console.log(`（复用已存 session，无需重新登录。claude/chatgpt 会弹 headed 窗口，请勿操作）\n`);

  const results: ProbeResult[] = [];
  for (const p of providers) {
    const adapter = ADAPTERS[p]();
    console.log(`\n───────── ${p} ─────────`);
    const r = await probeOne(p, adapter);
    results.push(r);
    console.log(renderText(r));
  }

  // 汇总表
  console.log('\n\n========== 侦察汇总表 ==========');
  console.log(
    ['provider', 'channel', 'transport', 'encrypted', 'endMarker', 'chunkMode', 'ws', 'pathname'].join('\t'),
  );
  for (const r of results) {
    console.log(
      [
        r.provider,
        r.resourceType ?? '-',
        r.transport,
        r.encrypted ? 'YES' : 'no',
        r.endMarker ?? '-',
        r.chunkMode,
        r.wsUrls.length ? 'WS' : '-',
        r.endpointPathname ?? '-',
      ].join('\t'),
    );
  }
  console.log(`\n明细已写入：data/protocol-probe/{provider}.json|.txt`);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
