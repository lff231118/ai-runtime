/**
 * verify-step3-review.ts — 自动核验 P5 Step 3 的 Claude 评审采纳项。
 *
 * 覆盖的评审点：
 *   - ② ensureWatchers 区分两种失败：仅在「浏览器已运行但仍失败」时 warn（T1 后半 / T2）
 *   - ⑥ 组合风险自愈：常驻 page 连续失败达阈值(3)丢弃并重建（T4，加速）
 *   - ① 停按钮的 server 侧闸门 control/stop 行为（T3；GUI 的 window.confirm 弹窗属视觉项，见文档）
 *
 * 不覆盖（GUI 视觉，需人工，见 docs/p5-step3-review-verify.md）：
 *   - ① 的 window.confirm 弹窗文案
 *   - ③ 关窗 → electron quit（无孤儿）
 *   - ⑤ GUI「操作日志」区渲染（server 侧日志已在 T1–T3 抓到，GUI 仅是镜像）
 *
 * 运行（带显示器机器，已 login 过至少 claude；其余 provider 缺失不影响 T1/T3）：
 *   cd /d d:\vscodeworkefile\workbuddy\ai-runtime
 *   set AIRUNTIME_PROXY=http://127.0.0.1:7897
 *   node_modules\.bin\tsx.cmd src\debug\verify-step3-review.ts
 *
 * 输出：data/debug/step3-review-<iso>.json（结构化结论 + 抓到的 warn 原文 + 完整日志缓冲）。
 * 完成后把该 json 路径发我（或直接说「跑完了」，我 glob 最新一份 Read），无需你贴终端。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import { fileURLToPath } from 'node:url';
import { RuntimeCore } from '../core/RuntimeCore.js';
import { RuntimeHttpServer } from '../server/RuntimeHttpServer.js';
import { BrowserManager, sessionPath } from '../browser/BrowserManager.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';
import { ClaudeAdapter } from '../providers/claude.js';
import { GeminiAdapter } from '../providers/gemini.js';
import { DeepSeekAdapter } from '../providers/deepseek.js';
import { QwenAdapter } from '../providers/qwen.js';
import { SessionWatcher } from '../session/SessionWatcher.js';
import type { ProviderAdapter } from '../providers/base.js';

const TEST_PORT = 8799; // 避开 8787（用户可能在跑 GUI Core），本 harness 自管 Core
const WARN_RE =
  /\[airuntime\] watchSession (\w+) 启动失败（浏览器已运行，疑似 session 文件损坏或探测逻辑异常）/;

type LogEntry = { ts: string; level: string; line: string };
type Result = { name: string; pass: boolean; detail: string; evidence?: unknown };

const logBuf: LogEntry[] = [];
const origLog = console.log.bind(console);
const origWarn = console.warn.bind(console);
const origError = console.error.bind(console);
// 顶层先 wrap：server.listen() 会再 wrap 一层（用于 SSE 广播），两层叠加后
// 每条日志既照常打印、又被我们缓冲进 logBuf（warn 抓取来源）。
console.log = (...a: unknown[]) => {
  logBuf.push({ ts: new Date().toISOString(), level: 'log', line: a.map(String).join(' ') });
  origLog(...a);
};
console.warn = (...a: unknown[]) => {
  logBuf.push({ ts: new Date().toISOString(), level: 'warn', line: a.map(String).join(' ') });
  origWarn(...a);
};

function post(
  port: number,
  p: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: p,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, json: buf ? JSON.parse(buf) : null });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: null });
          }
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const findWarns = () => logBuf.filter((e) => WARN_RE.test(e.line));

async function main(): Promise<void> {
  const results: Result[] = [];
  const core = new RuntimeCore();
  core.register(new ChatGptAdapter());
  core.register(new ClaudeAdapter());
  core.register(new GeminiAdapter());
  core.register(new DeepSeekAdapter());
  core.register(new QwenAdapter());

  const server = new RuntimeHttpServer(core, TEST_PORT);
  await server.listen();

  const claudePath = sessionPath('claude');
  const claudeBackup = claudePath + '.review-bak';
  const hasClaude = fs.existsSync(claudePath);
  if (hasClaude) fs.copyFileSync(claudePath, claudeBackup);

  try {
    // ---- T1 baseline（② 前半）：启成功后，运行态不为「未启动」刷空 warn ----
    logBuf.length = 0;
    const r1 = await post(TEST_PORT, '/api/control/start', { offscreen: true });
    await sleep(3000); // 等各 watcher 首轮 immediate tick（checkOnce 会真实导航 homeUrl）
    const warns1 = findWarns();
    results.push({
      name: 'T1 baseline：control/start(offscreen) 成功；运行态不刷空 warn',
      pass: r1.status === 200 && r1.json?.browserRunning === true && warns1.length === 0,
      detail: `startStatus=${r1.status} browserRunning=${r1.json?.browserRunning} 捕获 watchSession 启动失败 warn=${warns1.length} 条`,
      evidence: warns1,
    });

    // ---- T2 warn（② 后半）：破坏 claude session 后再 start，应仅 running 态出现指定 warn ----
    if (hasClaude) {
      await post(TEST_PORT, '/api/control/stop'); // 清 providerWatchers，否则 claude 已存在被跳过、不再触发创建
      await sleep(500);
      fs.writeFileSync(claudePath, JSON.stringify({ cookies: 'not-an-array', origins: 'nope' }));
      logBuf.length = 0;
      const r2 = await post(TEST_PORT, '/api/control/start', { offscreen: true });
      await sleep(3000);
      const warns2 = findWarns();
      const claudeWarn = warns2.find((w) => w.line.includes('claude'));
      results.push({
        name: 'T2 warn：破坏 claude session 后 start → 仅 running 态出现指定 warn',
        pass: r2.status === 200 && !!claudeWarn,
        detail: `startStatus=${r2.status} 捕获 watchSession 启动失败 warn=${warns2.length} 条；命中 claude=${!!claudeWarn}`,
        evidence: warns2,
      });
      fs.copyFileSync(claudeBackup, claudePath); // 立即恢复，避免污染后续 T3
      await post(TEST_PORT, '/api/control/stop');
      await sleep(500);
    } else {
      results.push({
        name: 'T2 warn：破坏 claude session',
        pass: false,
        detail: '未找到 data/sessions/claude.json，跳过（需先 login claude 才能构造坏 session）',
      });
    }

    // ---- T3 stop（① server 侧）：control/stop 返回 200 + browserRunning:false ----
    logBuf.length = 0;
    const r3 = await post(TEST_PORT, '/api/control/start', { offscreen: true });
    await sleep(500);
    const r3b = await post(TEST_PORT, '/api/control/stop');
    await sleep(500);
    results.push({
      name: 'T3 stop：control/stop 返回 200 + browserRunning:false',
      pass:
        r3.status === 200 &&
        r3b.status === 200 &&
        r3b.json?.browserRunning === false &&
        !core.isBrowserRunning,
      detail: `startStatus=${r3.status} stopStatus=${r3b.status} stopBrowserRunning=${r3b.json?.browserRunning} core.isBrowserRunning=${core.isBrowserRunning}`,
    });

    // ---- T4 自愈（⑥）：常驻 page 连续失败达阈值(3)丢弃并重建 ----
    // 加速：独立 headless 浏览器 + intervalMs=800 + homeUrl 指向不可达地址（page.goto 立即 ECONNREFUSED）→
    // 每次 checkOnce 必抛 → 累计失败；计数 newPage 调用以检测「重建」（≥2 表示初始 + 重建）。
    const bm = new BrowserManager();
    await bm.launch({ headless: true, stealth: true });
    let newPageCount = 0;
    // Step 4：watcher 自建 ctx（browser.newContext(loader())），故 wrap 新建 ctx 的 newPage 计次。
    const origNewContext = bm.instance.newContext.bind(bm.instance) as (
      ...args: any[]
    ) => Promise<any>;
    (bm.instance as any).newContext = async (...args: any[]) => {
      const c = await origNewContext(...args);
      const origNewPage = c.newPage.bind(c);
      c.newPage = async (...a2: any[]) => {
        newPageCount++;
        return origNewPage(...a2);
      };
      return c;
    };
    const stub = {
      config: { homeUrl: 'http://127.0.0.1:1/never', name: 'stub' },
      checkSessionValid: async () => true,
      gotoLogin: async () => {},
    } as unknown as ProviderAdapter;
    const watcher = new SessionWatcher(bm, stub, () => undefined, 800);
    let changes = 0;
    watcher.start(() => changes++);
    await sleep(3500); // 首 tick + 3×800ms ≈ 覆盖阈值 3 次失败 → 触发重建
    const rebuilt = newPageCount >= 2;
    watcher.stop();
    await bm.close();
    results.push({
      name: 'T4 自愈：常驻 page 连续失败达阈值(3)丢弃并重建',
      pass: rebuilt,
      detail: `newPage 调用次数=${newPageCount}（≥2 表示初始+重建）；状态回调次数=${changes}`,
      evidence: { newPageCount, statusChanges: changes },
    });
  } finally {
    await server.close().catch(() => {});
    await core.stop().catch(() => {});
    if (hasClaude && fs.existsSync(claudeBackup)) {
      fs.copyFileSync(claudeBackup, claudePath);
      fs.unlinkSync(claudeBackup);
    }
  }

  const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/debug');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportPath = path.join(outDir, `step3-review-${stamp}.json`);
  const report = {
    generatedAt: new Date().toISOString(),
    testPort: TEST_PORT,
    summary: { total: results.length, passed: results.filter((r) => r.pass).length },
    results,
    capturedWarns: logBuf.filter((e) => WARN_RE.test(e.line)),
    fullLog: logBuf,
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  origLog(`\n[verify-step3-review] 报告已写出：${reportPath}`);
  origLog(
    `[verify-step3-review] 结论：${report.summary.passed}/${report.summary.total} 通过`,
  );
}

main().catch((e) => {
  origError(e);
  process.exit(1);
});
