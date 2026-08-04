/**
 * Step 3 真机双轨对照脚本（验证网络捕获方案 vs 选择器方案的一致性）
 * ------------------------------------------------------------------
 * 运行矩阵：5 Provider × 1 prompt（约 200 字回答）× 1 轮 = 5 次真实浏览器调用。
 *   —— 控制调用频次，降低触发风控/验证码的概率（原 20 次集中在同一 session 易撞限流）。
 *
 *   Provider：qwen / deepseek / claude / chatgpt / gemini
 *   prompt ：每轮从 QUESTION_BANK（15 道不同主题）随机洗牌弹出，单次运行内不重复，
 *            避免反复发送同一道题被风控识别为机器人。题目均引导生成中等长度回复。
 *   模式    ：NETWORK_CAPTURE=shadow（默认；选择器权威，网络仅记相似度）
 *
 * 为什么不直接用 ExecutionEngine.execute()？
 *   execute() 的返回类型是 Promise<string>，它内部调用 captureAnswer 拿到
 *   CaptureAnswerResult（含 similarity / netText / selText / source / netError）
 *   之后**只取 .text 返回，其余字段全部丢弃**。本脚本需要这些字段做双轨对照，
 *   因此这里直接驱动与 execute 完全同构的 adapter 管线（openNewChat →
 *   checkSessionValid → beginNetworkCapture → sendPrompt → waitForResponse →
 *   captureAnswer → dispose + 关 page），从而拿到完整结果。本质上验证的就是
 *   execute 走的同一套代码路径。
 *   （Step 4 前置建议：把 execute 的返回类型改为 CaptureAnswerResult，让生产调用
 *    也能透出相似度/网络文本，而不是丢弃——届时本脚本可改回调用 execute。）
 *
 * 失败分类（Step 4 解读数据时必须分开看，不能混为一谈）：
 *   - LOGIN_EXPIRED   ：storageState 缺失/加载失败，或 openNewChat 后 checkSessionValid=false
 *   - BLOCKED_SUSPECTED：selText 命中风控/验证码关键词（被限流，不是方案问题）
 *   - ERROR           ：send/wait/capture 抛异常（导航中断、超时等），error 字段记原因
 *   另设 netStatus（与上面正交）：ok=网络抓到 / miss=网络未抓到(协议配置疑似有误) / error=网络提取异常
 *
 * 反风控：每次调用之间随机 sleep 3~8s，不连续打。
 *
 * 运行（需在带显示器的机器上、且有 5 个 Provider 的有效 storageState；CMD 环境示例）：
 *   cd /d d:\vscodeworkefile\workbuddy\ai-runtime
 *   set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
 *   set AIRUNTIME_PROXY=http://127.0.0.1:7897
 *   node_modules\.bin\tsx.cmd src\debug\test-dual-track.ts
 *
 * 自定义长 prompt 验证（覆盖题库，用于确认长答案下选择器是否仍完整，不截断）：
 *   set PROVIDERS=qwen
 *   set AIRUNTIME_PROMPT=请详细论述量子计算的基本原理，包括量子比特、叠加态、纠缠与量子门，并举例说明，字数在800字以上。
 *   node_modules\.bin\tsx.cmd src\debug\test-dual-track.ts
 *   —— 设了 AIRUNTIME_PROMPT 时，promptType 记 "CUSTOM"，跳过题库洗牌。
 *   注：必须用 AIRUNTIME_PROMPT 而非 PROMPT——后者是 CMD 保留变量（控制提示符外观），设为中文会被吞掉。
 */
import { type Browser, type BrowserContext, type Page } from 'playwright';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BrowserManager } from '../browser/BrowserManager.js';
import { SessionManager } from '../session/SessionManager.js';
import type { CaptureAnswerResult, ProviderAdapter } from '../providers/base.js';
import { similarity } from '../providers/BaseWebChatAdapter.js';
import { QwenAdapter } from '../providers/qwen.js';
import { DeepSeekAdapter } from '../providers/deepseek.js';
import { ClaudeAdapter } from '../providers/claude.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';
import { GeminiAdapter } from '../providers/gemini.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUT_JSON = path.resolve(__dirname, '../../data/step3-dual-track.json');

// ---- 矩阵定义 ----
const PROVIDERS = ['qwen', 'deepseek', 'claude', 'chatgpt', 'gemini'] as const;
type ProviderName = (typeof PROVIDERS)[number];

// 题目库：不同主题、各自引导生成约 200 字回复。每轮运行从本库随机洗牌弹出，
// 单次运行内不重复（同一次复测不会连发同一道题）。也可跨次运行自然随机。
const QUESTION_BANK: string[] = [
  '请用 200 字左右简要解释光合作用的主要过程，包括光反应和暗反应。',
  '用约 200 字说明为什么白天的天空是蓝色的，提到瑞利散射。',
  '用 200 字左右介绍第二次世界大战爆发的主要原因，列举两个关键点。',
  '请用 200 字简要说明互联网的基本工作原理，包括数据包与路由。',
  '用 200 字左右解释为什么海水是咸的，涉及河流搬运与蒸发。',
  '请用约 200 字说明疫苗是如何让人体产生免疫保护的。',
  '用 200 字左右简要解释区块链的基本工作原理与去中心化含义。',
  '请用 200 字说明蜜蜂在生态系统中的作用，尤其对植物授粉的意义。',
  '用约 200 字解释地震是怎么形成的，涉及板块运动。',
  '请用 200 字左右说明咖啡因是如何影响人体中枢神经系统的。',
  '用 200 字简要解释气候变化的主要人为原因，包括温室气体。',
  '请用约 200 字介绍心理学中的"首因效应"，并举一例。',
  '用 200 字左右说明为什么地球上会有春夏秋冬四季变化。',
  '请用 200 字简要解释通货膨胀是什么，以及它如何影响物价。',
  '用约 200 字说明巴洛克音乐的主要特点，可以提到复调与通奏低音。',
];

// 洗牌后的题目队列：每轮运行重新洗牌，弹出即消耗，空了再洗一副（避免单次运行内重复）。
let questionQueue: number[] = [];
function refillQueue(): void {
  questionQueue = QUESTION_BANK.map((_, i) => i);
  for (let i = questionQueue.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [questionQueue[i], questionQueue[j]] = [questionQueue[j], questionQueue[i]];
  }
}
function nextQuestion(): { text: string; tag: string } {
  if (questionQueue.length === 0) refillQueue();
  const idx = questionQueue.pop()!;
  return { text: QUESTION_BANK[idx], tag: `Q${String(idx + 1).padStart(2, '0')}` };
}

// 允许通过环境变量 PROVIDERS=deepseek,gemini 只跑指定 Provider（更新登录态后单独复测用）。
// 不设置则跑全部 5 家。非法或空值回退到全量。
const envProviders = (process.env.PROVIDERS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const TARGETS: ProviderName[] =
  envProviders.length > 0 && envProviders.every((p) => (PROVIDERS as readonly string[]).includes(p))
    ? (envProviders as ProviderName[])
    : [...PROVIDERS];

const ADAPTERS: Record<ProviderName, () => ProviderAdapter> = {
  qwen: () => new QwenAdapter(),
  deepseek: () => new DeepSeekAdapter(),
  claude: () => new ClaudeAdapter(),
  chatgpt: () => new ChatGptAdapter(),
  gemini: () => new GeminiAdapter(),
};

// 各 Provider 网络层 host（与 protocols.ts 对齐），用于 netStatus=miss 时采集真实 POST pathname 做诊断。
const HOSTS: Record<ProviderName, string> = {
  qwen: 'chat.qwen.ai',
  deepseek: 'chat.deepseek.com',
  claude: 'claude.ai',
  chatgpt: 'chatgpt.com',
  gemini: 'gemini.google.com',
};

// 风控/验证码关键词（中英文）。命中即标记 BLOCKED_SUSPECTED。
const BLOCK_RE =
  /captcha|verify you('| a)?re human|unusual traffic|rate[- ]?limit|too many requests|access denied|security check|robot|cloudflare|just a moment|人机验证|请完成安全验证|异常流量|请验证您是|verify it's you|防机器人/i;

// ---- 结果记录 ----
type Status = 'OK' | 'LOGIN_EXPIRED' | 'BLOCKED_SUSPECTED' | 'ERROR';
type NetStatus = 'ok' | 'miss' | 'error';

interface Step3Record {
  provider: string;
  promptType: string; // 题目标签，如 Q03
  promptText?: string; // 本轮实际发送的题目（验证用，且确认每轮不同）
  round: number;
  ts: string;
  status: Status;
  source?: 'selector' | 'network' | 'network-fallback';
  similarity?: number;
  netStatus?: NetStatus;
  netTextLen?: number;
  selTextLen?: number;
  netError?: string;
  note?: string;
  error?: string;
  // 证据（诊断用，截断到 4000 字符避免 JSON 过大）：
  netTextFull?: string; // 网络抓到的完整文本（netStatus=ok 时）
  selTextFull?: string; // 选择器抓到的完整文本
  candidateUrls?: string[]; // netStatus=miss 时采集到的同 host POST pathname（揭示真实流端点）
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand34s = () => 3000 + Math.floor(Math.random() * 5000); // 3~8s

/** 单次执行：与 ExecutionEngine.execute 同构，但透出完整 CaptureAnswerResult */
async function runOnce(
  adapter: ProviderAdapter,
  ctx: BrowserContext,
  provider: ProviderName,
  promptText: string,
  promptTag: string,
  round: number,
): Promise<Step3Record> {
  const base: Omit<Step3Record, 'status'> = {
    provider,
    promptType: promptTag,
    promptText,
    round,
    ts: new Date().toISOString(),
  };
  const page: Page = await ctx.newPage();

  // 诊断监听：记录本 Provider host 下的所有 POST pathname，netStatus=miss 时据此揭示真实流端点。
  const seenUrls = new Set<string>();
  const onResp = (r: { url: () => string; request: () => { method: () => string } }): void => {
    try {
      const u = new URL(r.url());
      if (u.host === HOSTS[provider] && r.request().method() === 'POST') seenUrls.add(u.pathname);
    } catch {
      /* ignore */
    }
  };
  ctx.on('response', onResp);

  try {
    await adapter.openNewChat(page);

    // 登录态探测：未登录/跳登录页/落地页还在验证码，直接判 LOGIN_EXPIRED，
    // 不浪费一次调用与限流预算。
    const online = await adapter.checkSessionValid(page);
    if (!online) {
      return { ...base, status: 'LOGIN_EXPIRED', note: 'session invalid/interstitial on open' };
    }

    adapter.beginNetworkCapture?.(ctx); // sendPrompt 之前挂监听
    await adapter.sendPrompt(page, promptText);
    // 单 prompt（约 200 字回复）流式输出有限，120s 充裕，避免回复未出完就关页面。
    const waitMs = 120_000;
    // 信号 C 已在 deepseek（happy path：selText 34→249、similarity 1.4%→92%）与 chatgpt
    // （网络层失效降级：netStatus miss → waitCompleteText 返回 null → 优雅回 DOM A/B，不卡 120s）
    // 两条路径分别真机验证通过（commit 030b858）。Step 3 扩展到全部 provider：qwen 网络已验证可翻
    // （happy path），claude 网络文本乱码 / gemini 登录态等问题走同一降级保险，不会因启用信号 C 而变严重。
    // 本 toggle 翻转单独成 commit 2（扩展面风险，与核心机制的正确性风险隔离）。
    await adapter.waitForResponse(page, { timeoutMs: waitMs, useSignalC: true });
    const result: CaptureAnswerResult = await adapter.captureAnswer?.(page, ctx) ?? {
      text: await adapter.extractResponse(page),
      source: 'selector',
    };
    adapter.disposeNetworkCapture?.();

    const selText = result.selText ?? '';
    const netText = result.netText ?? null;
    // 优先用 captureAnswer 内部算好的相似度；兜底调用已 export 的 similarity。
    const sim =
      typeof result.similarity === 'number'
        ? result.similarity
        : similarity(selText, netText ?? '');
    const netStatus: NetStatus = result.netError
      ? 'error'
      : netText && netText.length > 0
        ? 'ok'
        : 'miss';

    // 证据字段（截断到 4000 字符）：netTextFull 验证网络文本真伪；selTextFull 验证选择器截断；
    // candidateUrls 在 miss 时列出真实 POST pathname，直接揭示协议 pathname 写错的位置。
    const cap = (s: string | null) => (s && s.length > 4000 ? s.slice(0, 4000) + '…[truncated]' : s ?? '');
    const evidence: Pick<Step3Record, 'netTextFull' | 'selTextFull' | 'candidateUrls'> = {
      netTextFull: netStatus === 'ok' ? cap(netText) : undefined,
      selTextFull: cap(selText),
      candidateUrls: netStatus === 'miss' ? [...seenUrls].slice(-12) : undefined,
    };

    // 风控/验证码拦截：跟 netError（网络提取失败）、登录过期区分开。
    if (BLOCK_RE.test(selText)) {
      return {
        ...base,
        status: 'BLOCKED_SUSPECTED',
        source: result.source,
        similarity: sim,
        netStatus,
        netTextLen: netText?.length ?? 0,
        selTextLen: selText.length,
        note: 'block/captcha keywords in selText',
        ...evidence,
      };
    }

    return {
      ...base,
      status: 'OK',
      source: result.source,
      similarity: sim,
      netStatus,
      netTextLen: netText?.length ?? 0,
      selTextLen: selText.length,
      netError: result.netError,
      ...evidence,
    };
  } catch (e) {
    adapter.disposeNetworkCapture?.();
    const msg = e instanceof Error ? e.message : String(e);
    return { ...base, status: 'ERROR', error: msg };
  } finally {
    ctx.off('response', onResp); // 清理诊断监听，避免跨调用泄漏
    await page.close().catch(() => {});
  }
}

function printRow(rec: Step3Record): void {
  const tag = `[${rec.provider.padEnd(8)}] ${rec.promptType.padEnd(4)}#${rec.round}`;
  if (rec.status === 'OK') {
    const sim = rec.similarity != null ? `${(rec.similarity * 100).toFixed(1)}%` : 'n/a';
    const net = rec.netStatus ?? '?';
    console.log(
      `  ${tag} OK     sim=${sim.padStart(6)} src=${rec.source ?? '?'} ` +
        `netLen=${(rec.netTextLen ?? 0).toString().padStart(5)} ` +
        `selLen=${(rec.selTextLen ?? 0).toString().padStart(5)} net=${net}`,
    );
  } else {
    const extra = rec.error ? `err=${rec.error.slice(0, 80)}` : rec.note ?? '';
    console.log(`  ${tag} ${rec.status.padEnd(16)} ${extra}`);
  }
}

function printSummary(records: Step3Record[]): void {
  const byStatus: Record<string, number> = {};
  for (const r of records) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;

  console.log('\n================ Step 3 汇总 ================');
  console.log(`总调用数: ${records.length}`);
  for (const s of ['OK', 'LOGIN_EXPIRED', 'BLOCKED_SUSPECTED', 'ERROR']) {
    console.log(`  ${s.padEnd(16)}: ${byStatus[s] ?? 0}`);
  }

  const ok = records.filter((r) => r.status === 'OK');
  const miss = ok.filter((r) => r.netStatus === 'miss');
  if (ok.length) {
    const avg = ok.reduce((a, r) => a + (r.similarity ?? 0), 0) / ok.length;
    console.log(`\nOK 平均相似度: ${(avg * 100).toFixed(1)}%`);
    console.log(`OK 中网络未抓到(netStatus=miss): ${miss.length} 次 —— 协议配置疑似有误，需优先排查`);
  }

  // 按 Provider 分组的相似度
  console.log('\n按 Provider（OK 平均相似度 / miss 次数）：');
  for (const p of PROVIDERS) {
    const prok = ok.filter((r) => r.provider === p);
    if (!prok.length) {
      console.log(`  ${p.padEnd(8)}: 无 OK 数据`);
      continue;
    }
    const a = prok.reduce((s, r) => s + (r.similarity ?? 0), 0) / prok.length;
    const m = prok.filter((r) => r.netStatus === 'miss').length;
    console.log(`  ${p.padEnd(8)}: ${(a * 100).toFixed(1)}%  (miss=${m})`);
  }
  console.log('=============================================');
}

async function main(): Promise<void> {
  // 强制 shadow：本脚本只做对照，不切换权威源。
  process.env.NETWORK_CAPTURE = process.env.NETWORK_CAPTURE || 'shadow';

  const bm = new BrowserManager();
  await bm.launch({ headless: false, stealth: true });
  console.log('[step3] 浏览器已启动（headed）。请确保 5 个 Provider 的 storageState 有效，且代理环境就绪。');

  const records: Step3Record[] = [];
  let firstCall = true;

  for (const provider of TARGETS) {
    console.log(`\n===== Provider: ${provider} =====`);

    const sessionFile = SessionManager.loadPath(provider);
    const hasSession = SessionManager.exists(provider);
    let ctx: BrowserContext | null = null;
    let ctxErr: string | null = null;
    if (hasSession) {
      try {
        ctx = await bm.newContext(sessionFile);
      } catch (e) {
        ctxErr = e instanceof Error ? e.message : String(e);
      }
    }

    // 自定义 prompt 覆盖：设了 AIRUNTIME_PROMPT 则跳过题库，打 "CUSTOM" 标签（长答案截断验证用）。
    // 不用 PROMPT（CMD 保留变量，会被吞）。
    const customPrompt = process.env.AIRUNTIME_PROMPT?.trim() || null;
    const baseQ =
      customPrompt != null
        ? { text: customPrompt, tag: 'CUSTOM' as const }
        : nextQuestion();
    for (const promptType of [baseQ]) {
      const round = 1;
      let rec: Step3Record;
      if (!ctx) {
        rec = {
          provider,
          promptType: promptType.tag,
          promptText: promptType.text,
          round,
          ts: new Date().toISOString(),
          status: 'LOGIN_EXPIRED',
          note: ctxErr ? `storageState load failed: ${ctxErr}` : 'storageState missing',
        };
      } else {
        const adapter = ADAPTERS[provider]();
        rec = await runOnce(adapter, ctx, provider, promptType.text, promptType.tag, round);
      }
      records.push(rec);
      printRow(rec);

      // 反风控：每次调用之间随机 3~8s。
      if (!firstCall) await sleep(rand34s());
      firstCall = false;
    }

    if (ctx) await ctx.close().catch(() => {});
  }

  await bm.close();

  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(records, null, 2));
  printSummary(records);
  console.log(`\n[step3] JSON 已写出: ${OUT_JSON}`);
}

main().catch((e) => {
  console.error('[step3] 致命错误：', e);
  process.exit(1);
});
