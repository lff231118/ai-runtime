// P7 验收日志校验 harness —— 读 GUI 自动落盘的 data/debug/gui-events.log，
// 取最近一次 session 段，断言关键验收事件齐全 + 有无 error，输出报告到
// data/debug/p7-gui-log-report.json（gitignored）。
//
// 用法：tsx src/debug/verify-p7-gui-log.ts
// 无日志/空日志时优雅提示：请先在真机 `npm run preelectron && npm run electron`
// 逐项点完 G1-G11 后关闭窗口，再运行本脚本。
//
// 设计意图（用户诉求）：GUI 运行时自动落结构化日志，workbuddy 直接读日志/报告，
// 免去人工把验收现象贴回对话。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LOG = path.join(REPO_ROOT, 'data', 'debug', 'gui-events.log');
const REPORT = path.join(REPO_ROOT, 'data', 'debug', 'p7-gui-log-report.json');

interface GuiEvent {
  ts: string;
  kind: string;
  event?: string;
  msg?: string;
  [k: string]: unknown;
}

function readEvents(): GuiEvent[] {
  try {
    const raw = fs.readFileSync(LOG, 'utf8').trim();
    if (!raw) return [];
    return raw.split('\n').map((l) => JSON.parse(l) as GuiEvent);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

function main(): void {
  const all = readEvents();
  if (all.length === 0) {
    const message =
      '未找到 GUI 验收日志。请先在真机运行 `npm run preelectron && npm run electron`，' +
      '逐项点完 G1-G11 后关闭窗口，再运行本脚本。';
    console.log('⚠ ' + message);
    const report = { pass: 0, fail: 0, flags: { noLog: true }, message };
    fs.mkdirSync(path.dirname(REPORT), { recursive: true });
    fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
    return;
  }

  // 只分析最后一个 session 段（GUI 最近一次运行；支持多窗口/多次运行累积）。
  const sessionIdx = all
    .map((e) => e.kind === 'session' && e.event === 'start')
    .lastIndexOf(true);
  const events = sessionIdx >= 0 ? all.slice(sessionIdx + 1) : all;

  const opMsgs = events
    .filter((e) => e.kind === 'op' && typeof e.msg === 'string')
    .map((e) => e.msg as string);
  const has = (re: RegExp): boolean => opMsgs.some((m) => re.test(m));
  // 本次会话是否出现过「保存响应要求重启(requiresRestart:true)」——决定 G9b 是否硬性项。
  // 若代理值未变（requiresRestart:false），重启按钮按设计禁用，不该强制要求 restart POST。
  const needsRestart = opMsgs.some((m) => /requiresRestart":true/.test(m));

  // 关键验收事件断言（对齐 docs/p7-gui-acceptance-packaging-plan.md §3 G 项）。
  const checks = [
    { id: 'G1', name: 'Core 连接 8787', ok: events.some((e) => e.kind === 'core' && e.event === 'connected') },
    { id: 'G2', name: '未连通有记录(可选)', ok: true, optional: true },
    { id: 'G3', name: '浏览器启动 POST /api/control/start', ok: has(/POST \/api\/control\/start/) },
    { id: 'G3b', name: '浏览器停止 POST /api/control/stop', ok: has(/POST \/api\/control\/stop/) },
    { id: 'G6', name: '触发登录', ok: has(/触发登录/) },
    { id: 'G6b', name: '登录保存确认', ok: has(/登录态已保存/) || has(/保存未执行/) },
    { id: 'G9', name: '设置保存 PUT /api/settings', ok: has(/PUT \/api\/settings/) },
    // G9b 条件项：仅当本次会话出现过「保存响应要求重启(requiresRestart:true)」时，才要求出现
    // 重启 POST；若未改需重启的配置（如代理值未变），重启按钮按设计禁用，N/A 通过（非失败）。
    { id: 'G9b', name: '代理重启 POST /api/settings/restart', ok: needsRestart ? has(/POST \/api\/settings\/restart/) : true, optional: !needsRestart },
  ];

  // 操作日志中显式失败/网络错误/未成功，视为 error 级（验收阻塞信号）。
  const errors = opMsgs.filter((m) => m.startsWith('✗') || /网络错误|保存失败|重启失败|未成功/.test(m));
  // 警告级（⚠ 开头，如代理需重启、启动未成功）。
  const warnings = opMsgs.filter((m) => m.startsWith('⚠'));

  const failed = checks.filter((c) => !c.ok && !c.optional);
  const report = {
    pass: checks.filter((c) => c.ok).length,
    fail: failed.length,
    checks,
    errors,
    warnings,
    flags: { noLog: false, hasErrors: errors.length > 0, hasWarnings: warnings.length > 0 },
    sessionEvents: events.length,
  };

  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));

  console.log('=== P7 GUI 验收日志校验 ===');
  for (const c of checks) console.log(`${c.ok ? '✓' : c.optional ? '·' : '✗'} ${c.id} ${c.name}`);
  console.log(`错误级操作: ${errors.length}  警告级: ${warnings.length}  本段事件数: ${events.length}`);
  console.log(`报告已写入 ${REPORT}`);
  if (failed.length > 0 || errors.length > 0) {
    console.log('⚠ 存在失败项或错误级操作，需人工确认（见报告 errors / checks）。');
  } else {
    console.log('✅ 关键验收事件齐全且无错误级操作，P7a 可视为通过。');
  }
}

main();
