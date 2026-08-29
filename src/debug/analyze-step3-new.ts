/**
 * 本地分析脚本（不启浏览器、不消耗真实调用）：读主 harness 写出的 data/step3-dual-track.json，
 * 对每个 OK 记录做字符级 LCS diff，定位 netText 与 selText 的差异片段。
 *
 * 用途：双轨相似度偏低时，快速看清「网络捕获比 DOM 选择器多/少了什么」——
 *   net 独有片段即 extractor 多抓 / sel 漏抓的内容；sel 独有片段反之。
 *   原本为 qianwen/yuanbao 两个新 provider 的对照 JSON 而建，集成进主 harness 后，
 *   主 JSON 已含全部 7 家 provider，故这里改读主 harness 输出，作为通用分析器保留。
 *
 * 运行（本机，无需显示器 / 代理）：
 *   cd /d d:\vscodeworkefile\workbuddy\ai-runtime
 *   set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
 *   node_modules\.bin\tsx.cmd src\debug\analyze-step3-new.ts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { similarity } from '../providers/BaseWebChatAdapter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IN = path.resolve(__dirname, '../../data/step3-dual-track.json');

interface Rec {
  provider: string;
  promptType: string;
  round: number;
  status: string;
  similarity?: number;
  netStatus?: string;
  netTextLen?: number;
  selTextLen?: number;
  deepThink?: boolean;
  netTextFull?: string;
  selTextFull?: string;
}

function lcsRuns(a: string, b: string): { type: 'a' | 'b' | 'both'; s: string }[] {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const runs: { type: 'a' | 'b' | 'both'; s: string }[] = [];
  const push = (t: 'a' | 'b' | 'both', c: string) => {
    const last = runs[runs.length - 1];
    if (last && last.type === t) last.s += c;
    else runs.push({ type: t, s: c });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push('both', a[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      push('a', a[i]);
      i++;
    } else {
      push('b', b[j]);
      j++;
    }
  }
  while (i < n) push('a', a[i++]);
  while (j < m) push('b', b[j++]);
  return runs;
}

function headTail(s: string, k = 40): string {
  if (s.length <= k * 2) return s;
  return s.slice(0, k) + ' …[…]' + s.slice(-k);
}

function main(): void {
  if (!fs.existsSync(IN)) {
    console.error(`[analyze] 找不到 ${IN} —— 请先跑 test-dual-track-new.ts 生成。`);
    process.exit(1);
  }
  const recs: Rec[] = JSON.parse(fs.readFileSync(IN, 'utf8'));
  const ok = recs.filter((r) => r.status === 'OK' && r.netTextFull && r.selTextFull);
  if (!ok.length) {
    console.log('[analyze] 无 OK 且含全文的记录可分析。');
    return;
  }
  for (const r of ok) {
    const a = r.selTextFull!;
    const b = r.netTextFull!;
    const reSim = similarity(a.replace(/\r/g, ''), b.replace(/\r/g, ''));
    console.log('\n========================================');
    console.log(
      `provider=${r.provider}  prompt=${r.promptType}  round=${r.round}` +
        `${r.deepThink ? '  [深度思考]' : ''}  netStatus=${r.netStatus}`,
    );
    console.log(
      `记录相似度=${(r.similarity! * 100).toFixed(1)}%  复核4gram=${(reSim * 100).toFixed(1)}%` +
        `  selLen=${a.length}  netLen=${b.length}  Δ=${b.length - a.length}`,
    );
    const runs = lcsRuns(a, b);
    let onlyA = '';
    let onlyB = '';
    for (const run of runs) {
      if (run.type === 'a') onlyA += run.s;
      else if (run.type === 'b') onlyB += run.s;
    }
    console.log(`--- sel 独有 (仅在 DOM 选择器文本中) ---`);
    console.log(onlyA ? JSON.stringify(onlyA) : '(无)');
    console.log(`--- net 独有 (仅在网络捕获文本中) ---`);
    console.log(onlyB ? JSON.stringify(onlyB) : '(无)');
    console.log(`--- sel 首尾 ---\n${headTail(a)}`);
    console.log(`--- net 首尾 ---\n${headTail(b)}`);
  }
  console.log('\n[analyze] 完成。net 独有片段即 extractor 多抓/sel 漏抓的内容；sel 独有片段反之。');
}

main();
