/**
 * verify-110-session-expired.ts — #110 真机重验 harness（自动落盘，agent 读 JSON 判定）。
 *
 * 目的：用三个旧 session（claude/chatgpt/gemini）headed 真机复测，判定
 *   - openNewChat 的裸 timeout:30000 是否会被慢水合撞到（#110 同构残留风险，裁定②对象）
 *   - sendPrompt 的 60s（SEND_INPUT_WAIT_MS）修复是否就位（裁定③「确认已修复」）
 *
 * 真实调用点：BaseWebChatAdapter.openNewChat(:111, 30000) / sendPrompt(:133, 60000)。
 *
 * 用法（带显示器的机器，旧 session 原样保留、不要重登）：
 *   node_modules\.bin\tsx.cmd src\debug\verify-110-session-expired.ts            # 跑全部
 *   node_modules\.bin\tsx.cmd src\debug\verify-110-session-expired.ts claude     # 只跑 claude
 *
 * 输出：data/debug/110-session-expired-report.json（每项含 openNewChat/sendPrompt 的 ok/ms/error
 *       以及 verdict：openNewChat_timeout_30s / sendPrompt_timeout_or_error / both_ok / no_session / fatal_*）。
 * 代理走 AIRUNTIME_PROXY（与 login 一致）。OFFSCREEN=0 可强制窗口可见（如需手动干预）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserManager, sessionPath } from '../browser/BrowserManager.js';
import { ClaudeAdapter } from '../providers/claude.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';
import { GeminiAdapter } from '../providers/gemini.js';
import type { ProviderAdapter } from '../providers/base.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, '../../data/debug/110-session-expired-report.json');

const ADAPTERS: Record<string, new () => ProviderAdapter> = {
  claude: ClaudeAdapter,
  chatgpt: ChatGptAdapter,
  gemini: GeminiAdapter,
};

// 各 provider 用不同 prompt，避免「同 prompt 同 session 反复发」触发风控（memory 硬规矩）。
const PROMPTS: Record<string, string> = {
  claude:
    '请详细介绍一下中国明朝的历史，包括政治、经济、文化、军事、外交等方面的发展脉络，' +
    '并举例说明若干关键事件与人物，篇幅尽量充实。',
  chatgpt: '请用大约 200 字介绍一下量子计算的基本原理和当前的主要研究进展。',
  gemini: '请用大约 200 字解释一下什么是大语言模型，以及它的训练大致包含哪些阶段。',
};

interface StageResult {
  ok: boolean;
  ms: number;
  error?: string;
}
interface ProvResult {
  provider: string;
  sessionValid: boolean | null;
  openNewChat: StageResult;
  sendPrompt?: StageResult;
  verdict: string;
}

async function runProvider(
  name: string,
  AdapterCls: new () => ProviderAdapter,
): Promise<ProvResult> {
  const sp = sessionPath(name);
  if (!fs.existsSync(sp)) {
    return {
      provider: name,
      sessionValid: null,
      openNewChat: { ok: false, ms: 0, error: `找不到 storageState: ${sp}` },
      verdict: 'no_session',
    };
  }

  const bm = new BrowserManager();
  const offscreen = process.env.OFFSCREEN !== '0';
  await bm.launch({ headless: false, stealth: true, offscreen });
  const ctx = await bm.newContext(sp);
  const page = await ctx.newPage();
  const adapter = new AdapterCls();

  const res: ProvResult = {
    provider: name,
    sessionValid: null,
    openNewChat: { ok: false, ms: 0 },
    verdict: '',
  };

  try {
    // 1) 先判定 session 是否还有效（区分「真过期」与「超时误判」）
    await page
      .goto(adapter.config.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
      .catch(() => {});
    await page.waitForTimeout(5000);
    res.sessionValid = await adapter.checkSessionValid(page).catch(() => null);

    // 2) openNewChat（裸 timeout:30000 @ :111）—— 测残留风险
    const t0 = Date.now();
    try {
      await adapter.openNewChat(page);
      res.openNewChat = { ok: true, ms: Date.now() - t0 };

      // 3) sendPrompt（timeout:60000 @ :133）—— 确认 60s 修复就位
      const t1 = Date.now();
      try {
        await adapter.sendPrompt(page, PROMPTS[name] ?? 'hello');
        res.sendPrompt = { ok: true, ms: Date.now() - t1 };
        res.verdict = 'both_ok';
      } catch (e) {
        res.sendPrompt = {
          ok: false,
          ms: Date.now() - t1,
          error: String((e as Error).message).slice(0, 400),
        };
        res.verdict = 'sendPrompt_timeout_or_error';
      }
    } catch (e) {
      res.openNewChat = {
        ok: false,
        ms: Date.now() - t0,
        error: String((e as Error).message).slice(0, 400),
      };
      // openNewChat 内唯一硬超时就是 :111 的 30000，故可直接归因
      res.verdict = 'openNewChat_timeout_30s';
    }
  } catch (e) {
    res.verdict = `fatal_${String((e as Error).message).slice(0, 200)}`;
  } finally {
    await bm.close().catch(() => {});
  }
  return res;
}

async function main(): Promise<void> {
  const only = process.argv[2];
  const names = only ? [only] : Object.keys(ADAPTERS);
  const results: ProvResult[] = [];

  for (const n of names) {
    if (!ADAPTERS[n]) {
      console.error(`[verify-110] 未知 provider: ${n}（可选 claude/chatgpt/gemini）`);
      continue;
    }
    console.log(`\n===== ${n} =====`);
    const r = await runProvider(n, ADAPTERS[n]);
    results.push(r);
    console.log(JSON.stringify(r, null, 2));
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(results, null, 2));

  const hit = results.filter((r) => r.verdict === 'openNewChat_timeout_30s').length;
  console.log(`\n[report] 已写入 ${OUT}`);
  console.log(
    `[verdict] openNewChat 30s 裸超时命中 ${hit} / ${results.length}；` +
      `sendPrompt 60s 修复就位=${
        results.filter((r) => r.sendPrompt?.ok === true).length
      } / ${results.length}`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
