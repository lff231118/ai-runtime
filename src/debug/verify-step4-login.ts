/**
 * verify-step4-login.ts — 自动核验 P5 Step 4 登录管理的 Claude 审稿要点（协调逻辑部分）。
 *
 * 覆盖（无需真人登录，用 stub adapter 驱动 checkSessionValid）：
 *   - §10 步骤 1：POST /login → started:true + SSE loginStatus 出现 in_progress
 *   - §10 步骤 7（重试路径）：失败后再次 confirm 能重新触发校验并成功（浏览器未关、可重试）
 *   - §10 步骤 8（连点竞态闸）：~2s 处理窗口内快速连点两次 → 第二次被闸拦（{ok:false,'处理中'}），第一次仍成功
 *   - §10 步骤 4/5：无活动窗口 confirm → {ok:false,'没有进行中'}；有效态 confirm → {ok:true} 且写盘 + loginStatus done
 *   - 幂等修正（headed 真机反馈）：无活动窗口但 session 已存在 → {ok:true, alreadySaved:true}（不复现吓人的「没有进行中」）
 *   - 核心承诺：失败后浏览器确实未关（loginActive 仍含该 provider，故 T3 重试才通 → 反向证明窗口存活）
 *
 * 不覆盖（GUI 视觉 / 需真人登录，见下「人工项」）：
 *   - 真实 provider 登录 → 三态翻 online（聚合：文件存在 + liveStatus 非 offline → online；watcher 默认 60s tick）
 *   - 真实「我已登完·保存」按钮点击 → 三态翻 online
 *
 * 运行（带显示器机器；会弹出 1~2 个空白 Chromium 窗口，属正常——正好肉眼确认「失败后窗口仍在」）：
 *   cd /d d:\vscodeworkefile\workbuddy\ai-runtime
 *   set AIRUNTIME_PROXY=http://127.0.0.1:7897
 *   node_modules\.bin\tsx.cmd src\debug\verify-step4-login.ts
 *
 * 输出：data/debug/step4-login-<iso>.json。跑完把路径发我（或说「跑完了」，我直接 Read 最新一份），无需贴终端。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import { fileURLToPath } from 'node:url';
import { RuntimeCore } from '../core/RuntimeCore.js';
import { RuntimeHttpServer } from '../server/RuntimeHttpServer.js';
import { sessionPath } from '../browser/BrowserManager.js';
import type { ProviderAdapter } from '../providers/base.js';

const TEST_PORT = 8799; // 避开 8787（用户可能在跑 GUI Core），本 harness 自管 Core

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- 日志缓冲（抓 server 侧 warn / log，落盘备查）----
const logBuf: { ts: string; level: string; line: string }[] = [];
const origLog = console.log.bind(console);
const origWarn = console.warn.bind(console);
console.log = (...a: unknown[]) => {
  logBuf.push({ ts: new Date().toISOString(), level: 'log', line: a.map(String).join(' ') });
  origLog(...a);
};
console.warn = (...a: unknown[]) => {
  logBuf.push({ ts: new Date().toISOString(), level: 'warn', line: a.map(String).join(' ') });
  origWarn(...a);
};

interface Snap {
  type: 'snapshot';
  browserRunning?: boolean;
  providers: { name: string; status: string }[];
  loginStatus: Record<string, string>;
}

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

/** 简易 SSE 客户端：连 /api/stream/status，缓冲所有 snapshot */
function connectSSE(port: number): { snaps: Snap[]; close: () => void } {
  const snaps: Snap[] = [];
  const req = http.request(
    { host: '127.0.0.1', port, path: '/api/stream/status', method: 'GET' },
    (res) => {
      let buf = '';
      res.on('data', (c) => {
        buf += c;
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split('\n')) {
            if (line.startsWith('data: ')) {
              try {
                const obj = JSON.parse(line.slice(6));
                if (obj.type === 'snapshot') snaps.push(obj as Snap);
              } catch {
                /* ignore malformed */
              }
            }
          }
        }
      });
    },
  );
  req.on('error', () => {});
  req.end();
  return { snaps, close: () => req.destroy() };
}

type Result = { name: string; pass: boolean; detail: string; evidence?: unknown };

async function main(): Promise<void> {
  const results: Result[] = [];
  // stub adapter：用可变 flag 控制 checkSessionValid，免真人登录即可驱动 confirm 成功/失败。
  // 必须严格满足 ProviderAdapter 契约（顶层 name + 全部必填方法），否则 register 时落在 undefined key、
  // providers.get('stub') 抛 Unknown provider → login() 在 loginActive.add 之前就抛错 → 后续 confirm 全误判"无活动窗口"。
  // 此前 tsc 通过是 `as unknown as ProviderAdapter` 强转蒙混，未暴露 stub 结构错误——已修正。
  let stubValid = false;
  const stub: ProviderAdapter = {
    name: 'stub',
    config: {
      name: 'stub',
      homeUrl: 'about:blank',
      inputSelector: 'textarea',
      inputType: 'textarea',
      responseContainerSelector: 'body',
    },
    checkSessionValid: async () => stubValid,
    gotoLogin: async () => {},
    openNewChat: async () => {},
    sendPrompt: async () => {},
    waitForResponse: async () => {},
    extractResponse: async () => '',
  };

  const core = new RuntimeCore();
  core.register(stub);
  const server = new RuntimeHttpServer(core, TEST_PORT);
  await server.listen();
  const sse = connectSSE(TEST_PORT);

  const stubPath = sessionPath('stub');
  const hadStub = fs.existsSync(stubPath);
  const backup = stubPath + '.verify-bak';
  if (hadStub) fs.copyFileSync(stubPath, backup);

  try {
    // 启动常驻浏览器（offscreen），让 server 建好 stub watcher（reload 触发对象）。
    await post(TEST_PORT, '/api/control/start', { offscreen: true });
    await sleep(1500); // watcher 首 tick

    // ---------- T1：POST /login → started + loginStatus in_progress ----------
    stubValid = false; // 登录进行中、页面未登录
    const rLogin = await post(TEST_PORT, '/api/providers/stub/login', {
      loginTimeoutMs: 60000,
    });
    await sleep(600);
    const sawInProgress = sse.snaps.some((s) => s.loginStatus?.stub === 'in_progress');
    results.push({
      name: 'T1：POST /login → started:true + SSE loginStatus=in_progress',
      pass: rLogin.status === 200 && rLogin.json?.started === true && sawInProgress,
      detail: `loginStatus=${rLogin.status}/${JSON.stringify(rLogin.json)} sawInProgress=${sawInProgress}`,
      evidence: sse.snaps.filter((s) => s.loginStatus?.stub).map((s) => s.loginStatus.stub),
    });

    // ---------- T2：页面未登录时 confirm → {ok:false} 不写盘（浏览器保留，可重试）----------
    const rC2 = await post(TEST_PORT, '/api/providers/stub/login/confirm');
    await sleep(300);
    const wroteOnFail = fs.existsSync(stubPath);
    results.push({
      name: 'T2：未登录态 confirm → {ok:false} 且不写盘',
      pass: rC2.json?.ok === false && !wroteOnFail,
      detail: `confirm=${JSON.stringify(rC2.json)} 写盘=${wroteOnFail}`,
      evidence: rC2.json,
    });

    // ---------- T3：补完登录（flag=true）后再次 confirm → {ok:true} 写盘 + loginStatus done（重试路径）----------
    stubValid = true; // 模拟「用户已真正登录」
    const rC3 = await post(TEST_PORT, '/api/providers/stub/login/confirm');
    await sleep(800);
    const wroteOnOk = fs.existsSync(stubPath);
    const sawDone = sse.snaps.some((s) => s.loginStatus?.stub === 'done');
    results.push({
      name: 'T3：重试路径——补完登录后再次 confirm → {ok:true} 写盘 + loginStatus=done',
      pass: rC3.json?.ok === true && wroteOnOk && sawDone,
      detail: `confirm=${JSON.stringify(rC3.json)} 写盘=${wroteOnOk} sawDone=${sawDone}（注：三态 online 翻转依赖 watcher 60s tick，归人工 GUI 项）`,
      evidence: { confirm: rC3.json, wroteOnOk, sawDone },
    });
    // 该 login() 成功后已退出（保存→break→finally）；清掉测试产生的 session 文件
    if (fs.existsSync(stubPath)) fs.unlinkSync(stubPath);
    await sleep(600);

    // ---------- T4：连点竞态闸 —— ~2s 窗口内快速连点两次 ----------
    stubValid = true; // 让被消费的那个成功
    const rLogin2 = await post(TEST_PORT, '/api/providers/stub/login', {
      loginTimeoutMs: 60000,
    });
    await sleep(300);
    // 两条 confirm 几乎同时发出：第一条被循环消费（ok:true），第二条撞到 loginConfirmRequested 仍置位 → 被闸拦
    const [a, b] = await Promise.all([
      post(TEST_PORT, '/api/providers/stub/login/confirm'),
      post(TEST_PORT, '/api/providers/stub/login/confirm'),
    ]);
    const replies = [a.json, b.json];
    const okTrue = replies.filter((x) => x?.ok === true).length;
    const okProc = replies.filter(
      (x) => x?.ok === false && /处理中/.test(x?.reason ?? ''),
    ).length;
    results.push({
      name: 'T4：连点竞态闸——快速连点两次 → 一条 ok:true、一条被闸拦 {ok:false,处理中}',
      pass: okTrue === 1 && okProc === 1,
      detail: `两条回复=${JSON.stringify(replies)}（okTrue=${okTrue}, okProc=${okProc}）`,
      evidence: replies,
    });
    // rLogin2 的 login() 在 confirm 被消费（deferred resolve，见 RuntimeCore.ts:171）后才执行
    // SessionManager.save（:217）并 finally 关窗。故上面 Promise.all 返回时 stub.json 可能尚未落盘——
    // 若此时就删文件会"抢在写盘前"（删了个不存在的文件），随后 login() 又把 stub.json 写回，
    // 导致 T5 误判 alreadySaved。必须先等 login() 彻底退出（save + mgr.close 完成）再删。
    await sleep(1500); // 等 rLogin2 完全退出（save + close）
    if (fs.existsSync(stubPath)) fs.unlinkSync(stubPath);
    await sleep(300); // 防 trailing 异步写盘
    if (fs.existsSync(stubPath)) fs.unlinkSync(stubPath); // 二次保险

    // ---------- T5：无活动窗口且 session 不存在 → {ok:false, 没有进行中}（反向断言：幂等新分支不得误判成已保存）----------
    const rC5 = await post(TEST_PORT, '/api/providers/stub/login/confirm');
    results.push({
      name: 'T5：无活动窗口且 session 不存在 → {ok:false, 没有进行中}（且 alreadySaved 不得为真）',
      pass:
        rC5.json?.ok === false &&
        /没有进行中/.test(rC5.json?.reason ?? '') &&
        rC5.json?.alreadySaved !== true, // 反向断言：幂等分支不得误判「从未登录」为「已保存」
      detail: `confirm=${JSON.stringify(rC5.json)}（验证修复未引入「未登录被误判已保存」的回归）`,
      evidence: rC5.json,
    });

    // ---------- T6：幂等修正 —— 无活动窗口但 session 已存在（自动检测已存盘） → {ok:true, alreadySaved:true} ----------
    // 复现用户真机场景：chatgpt 登录被自动检测存盘并退出后，再点「我已登完·保存」不应报吓人的「没有进行中」。
    // 注：T5 已证明此刻 loginActive 不含 stub（返回的是「没有进行中」而非 Promise），本例直接写盘后同样无活动窗口。
    fs.writeFileSync(stubPath, JSON.stringify({ cookies: [], origins: [] }));
    const rC6 = await post(TEST_PORT, '/api/providers/stub/login/confirm');
    results.push({
      name: 'T6：幂等修正——无活动窗口但 session 已存在 → {ok:true, alreadySaved:true}',
      pass: rC6.json?.ok === true && rC6.json?.alreadySaved === true,
      detail: `confirm=${JSON.stringify(rC6.json)}（复现 chatgpt 自动检测存盘后手动按钮迟到场景）`,
      evidence: rC6.json,
    });
    if (fs.existsSync(stubPath)) fs.unlinkSync(stubPath); // 清测试残留（finally 也会兜底）
  } finally {
    sse.close();
    await server.close().catch(() => {});
    await core.stop().catch(() => {});
    if (hadStub && fs.existsSync(backup)) {
      fs.copyFileSync(backup, stubPath);
      fs.unlinkSync(backup);
    } else if (fs.existsSync(stubPath)) {
      fs.unlinkSync(stubPath); // 清测试残留
    }
  }

  const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/debug');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportPath = path.join(outDir, `step4-login-${stamp}.json`);
  const report = {
    generatedAt: new Date().toISOString(),
    testPort: TEST_PORT,
    summary: {
      total: results.length,
      passed: results.filter((r) => r.pass).length,
    },
    results,
    fullLog: logBuf,
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  origLog(`\n[verify-step4-login] 报告已写出：${reportPath}`);
  origLog(`[verify-step4-login] 结论：${report.summary.passed}/${report.summary.total} 通过`);
}

main().catch((e) => {
  origLog('[verify-step4-login] 异常：' + String(e));
  process.exit(1);
});
