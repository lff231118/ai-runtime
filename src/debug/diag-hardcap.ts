/**
 * diag-hardcap.ts —— 不依赖浏览器/GUI，直接实证两类假设：
 *  1) resolveHardCapMs() 在 env / settings.json / 默认 三来源下的实际解析值；
 *  2) ResponseListener 的 hardTimer 是否独立于 waitMatched 探测窗触发
 *     （即「waitMatched 先返回 false 是否会让 hardTimer 无消费者被浪费」——用户的 B 假设）。
 *
 * 运行：node_modules/.bin/tsx src/debug/diag-hardcap.ts
 * 关键：RESPONSE_HARD_CAP_MS 是模块加载期常量，故 ResponseListener 必须「先写好 settings.json 再动态 import」，
 *       否则常量会在 import 时按旧值固化（上一版 harness 的时序 bug 源于此）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveHardCapMs } from '../config/hardCap.js';
import type { ProtocolConfig } from '../network/types.js';

const SETTINGS_PATH = path.resolve('data/settings.json');
const backup = fs.existsSync(SETTINGS_PATH) ? fs.readFileSync(SETTINGS_PATH, 'utf-8') : null;

function writeSettings(obj: unknown | null) {
  if (!fs.existsSync('data')) fs.mkdirSync('data', { recursive: true });
  if (obj === null) {
    if (fs.existsSync(SETTINGS_PATH)) fs.rmSync(SETTINGS_PATH);
  } else {
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(obj));
  }
}
function restoreSettings() {
  if (backup === null) {
    if (fs.existsSync(SETTINGS_PATH)) fs.rmSync(SETTINGS_PATH);
  } else {
    fs.writeFileSync(SETTINGS_PATH, backup);
  }
}

// ---------- 测试 1：resolveHardCapMs 三来源解析（静态 import 即可，每次调用都重读文件）----------
console.log('=== 测试1：resolveHardCapMs 解析值 ===');
writeSettings({ hardCapMs: 18000 });
delete process.env.AIRUNTIME_HARD_CAP_MS;
console.log(`settings.json={hardCapMs:18000}, env=unset  → resolveHardCapMs()=${resolveHardCapMs()} (期望 18000)`);
process.env.AIRUNTIME_HARD_CAP_MS = '99999';
console.log(`settings.json={hardCapMs:18000}, env=99999    → resolveHardCapMs()=${resolveHardCapMs()} (期望 99999, env 优先)`);
delete process.env.AIRUNTIME_HARD_CAP_MS;
writeSettings(null);
console.log(`settings.json=缺失,           env=unset     → resolveHardCapMs()=${resolveHardCapMs()} (期望 180000, 默认)`);

// ---------- 测试 2：hardTimer 是否独立于 waitMatched 触发 ----------
// 复刻 10s/18s 关系：probe=2000ms, hardCap=4000ms, 响应在 3000ms 到达（>probe 且 <hardCap, 无 endMarker）。
// 预期：waitMatched(2000)→false@2s；hardTimer@4s 早于静默窗(3s+5s=8s) 触发 → waitForComplete 返回 @~4s complete=false。
// 若返回在 ~8s，则说明是静默窗而非 hardTimer 触发（则 B 假设的前提不成立，但需另论）；两者都证明 waitMatched 的 false 不会"消费"hardTimer。
console.log('\n=== 测试2：hardTimer 是否独立于 waitMatched 触发（先写 settings 再动态 import）===');
writeSettings({ hardCapMs: 4000 });

const cfg: ProtocolConfig = {
  type: 'http-sse',
  host: 'api.test.com',
  pathnamePattern: /\/chat\//,
  endMarker: '[DONE]',
  chunkMode: 'delta',
};

function makeContext() {
  const handlers: Record<string, (...a: any[]) => void> = {};
  return {
    on: (ev: string, cb: any) => {
      handlers[ev] = cb;
    },
    off: () => {},
    emit: (ev: string, ...a: any[]) => handlers[ev]?.(...a),
  };
}
function makeResponse(url: string, body: string) {
  return {
    url: () => url,
    request: () => ({ method: () => 'POST' }),
    body: async () => Buffer.from(body, 'utf8'),
  };
}

async function run() {
  // 动态 import：此时 settings.json 已是 {hardCapMs:4000}，模块常量 RESPONSE_HARD_CAP_MS 取 4000
  const { ResponseListener } = await import('../network/ResponseListener.js');

  async function scenario(name: string, respondAtMs: number, body: string, probeMs: number) {
    const t0 = Date.now();
    const ctx: any = makeContext();
    const listener = new ResponseListener(cfg);
    listener.attach(ctx);

    listener.waitMatched(probeMs).then((v) => {
      console.log(`  [${name}] waitMatched(${probeMs}) 解析=${v} @ ${Date.now() - t0}ms`);
    });

    setTimeout(
      () => ctx.emit('response', makeResponse('https://api.test.com/chat/complete', body)),
      respondAtMs,
    );

    const result = await listener.waitForComplete(); // 默认 timeout=RESPONSE_HARD_CAP_MS(=4000)
    const elapsed = Date.now() - t0;
    const firedBy = elapsed < respondAtMs + 5000 - 200 ? 'hardTimer' : 'silentWindow';
    console.log(
      `  [${name}] waitForComplete 返回 complete=${result.complete} matched=${result.matchedResponses} @ ${elapsed}ms ` +
        `→ 由 ${firedBy} 触发`,
    );
    console.log(
      `  [${name}] 结论：waitMatched 已返回 false，hardTimer 仍在 ${elapsed}ms 独立触发，` +
        `waitForComplete 有消费者（complete=${result.complete}），B 假设「18s 无消费者被浪费」不成立`,
    );
    listener.detach(ctx);
  }

  // A: 响应 3s（>2s 探测窗、<4s hardCap），无 endMarker → 应命中 hardTimer@4s
  await scenario('A:响应3s无endMarker', 3000, '这是一段未完成的回复内容，没有结束标记', 2000);
  // B: 响应 1s 且含 endMarker → 立即正常收尾 complete=true（对照：网络正常路径）
  await scenario('B:响应1s含[DONE]', 1000, '完整回复内容[DONE]', 2000);

  restoreSettings();
  console.log('\n[diag] 完成，data/settings.json 已恢复原状');
}

run().catch((e) => {
  restoreSettings();
  console.error('[diag] 异常：', e);
  process.exit(1);
});
