// P7b 实证 harness：验证 `node dist/cli/index.js serve` 能否真拉起 Core（坑1 修法 B 的门槛）。
//
// 用法：tsx src/debug/verify-p7b-spawn-node.ts
//
// 不依赖浏览器/登录态——`serve` 仅 listen HTTP（src/cli/index.ts:88），
// /api/health 立即可 200。本 harness 用自身 node 运行时（process.execPath）
// 作 spawn 目标，忠实模拟「main.ts 起一个独立 node 进程跑编译产物」。

import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVE_ENTRY = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');
const PORT = 8771;
const HEALTH_URL = `http://127.0.0.1:${PORT}/api/health`;
const MAX_MS = 15000;
const INTERVAL_MS = 300;

function log(...a: unknown[]): void {
  console.log('[verify-p7b-spawn-node]', ...a);
}

async function ping(): Promise<boolean> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(HEALTH_URL, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false; // ECONNREFUSED / 超时 → 视为没起
  } finally {
    clearTimeout(t);
  }
}

async function waitForHealth(): Promise<boolean> {
  const deadline = Date.now() + MAX_MS;
  while (Date.now() < deadline) {
    if (await ping()) return true;
    await new Promise((r) => setTimeout(r, INTERVAL_MS));
  }
  return false;
}

function main(): void {
  if (!fs.existsSync(SERVE_ENTRY)) {
    log(`FATAL: 编译产物不存在 ${SERVE_ENTRY}，请先 npm run build`);
    process.exit(2);
  }
  log(`spawn: ${process.execPath} ${SERVE_ENTRY} serve --port ${PORT}`);
  const child: ChildProcess = spawn(
    process.execPath,
    [SERVE_ENTRY, 'serve', '--port', String(PORT)],
    { stdio: ['ignore', 'pipe', 'pipe'], env: process.env },
  );
  let out = '';
  child.stdout?.on('data', (d) => {
    out += d.toString();
  });
  child.stderr?.on('data', (d) => {
    out += d.toString();
  });
  child.on('error', (err) => {
    log('spawn error:', err);
  });

  const finish = (code: number): void => {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    process.exit(code);
  };

  void waitForHealth().then((ok) => {
    if (ok) {
      log('PASS: node 成功拉起 Core，/api/health 200 就绪');
      finish(0);
    } else {
      log('FAIL: 超时内 /api/health 未就绪');
      log('--- child stdout/stderr ---\n' + out);
      finish(1);
    }
  });
}

void main();
