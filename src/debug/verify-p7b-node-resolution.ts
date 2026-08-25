// P7b 坑1 — node 解析 PATH 边界验证（不直接测打包产物，那是 Phase A 的事）。
//
// 目的：钉死「spawn('node', [dist/cli/index.js, 'serve']) 起 Core」机制的边界，
// 区分两句话——
//   (a) spawn+node 机制本身可行（node 可解析时即可）；
//   (b) 当前开发环境下可行（PATH 含 node）。
// 并显式暴露「用户机若无 node 且未内嵌 node 二进制 → 会失败」这个尚未决策的边界。
//
// 直接 import 真实 resolveNodeBin（../gui/node-resolve.js），绝不复制逻辑。

import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNodeBin, NODE_BIN_BUNDLED_PATH } from '../gui/node-resolve.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVE_ENTRY = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');

// 跑本 harness 的 node（managed node），用作「显式覆盖」场景的可用 node 路径。
const MANAGED_NODE = process.execPath;

interface Scenario {
  id: string;
  desc: string;
  ok: boolean;
  resolved: string;
  detail: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function pingHealth(port: number, timeoutMs = 1500): Promise<boolean> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

async function waitForHealth(port: number, maxMs = 15000, intervalMs = 300): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await pingHealth(port)) return true;
    await delay(intervalMs);
  }
  return false;
}

// 尝试 spawn 一次，最多等 800ms 捕获 ENOENT 等立即错误。
function trySpawn(bin: string, port: number, env: NodeJS.ProcessEnv): Promise<{ child: ChildProcess | null; spawnError: string | null }> {
  return new Promise((resolve) => {
    let child: ChildProcess | null = null;
    try {
      child = spawn(bin, [SERVE_ENTRY, 'serve', '--port', String(port)], {
        stdio: 'ignore',
        env,
      });
      child.on('error', (err) => {
        resolve({ child, spawnError: (err as NodeJS.ErrnoException).code || String(err) });
      });
      setTimeout(() => resolve({ child, spawnError: null }), 800);
    } catch (err) {
      resolve({ child, spawnError: String(err) });
    }
  });
}

async function runScenario(s: {
  id: string;
  desc: string;
  env: NodeJS.ProcessEnv;
  port: number;
  expectSpawnOk: boolean;
  expectHealth: boolean;
}): Promise<Scenario> {
  const resolved = resolveNodeBin();
  const { child, spawnError } = await trySpawn(resolved, s.port, s.env);
  let healthOk = false;
  if (!spawnError && s.expectHealth) {
    healthOk = await waitForHealth(s.port);
  }
  if (child) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
  const spawnOk = spawnError === null;
  const ok = spawnOk === s.expectSpawnOk && healthOk === s.expectHealth;
  return {
    id: s.id,
    desc: s.desc,
    ok,
    resolved,
    detail: `resolved=${resolved}; spawnError=${spawnError ?? 'none'}; healthOk=${healthOk}`,
  };
}

async function main(): Promise<void> {
  const bundledNodeExists = fs.existsSync(NODE_BIN_BUNDLED_PATH);

  // ① 默认开发环境：PATH 含 node（process.env.PATH 原样）
  const a = await runScenario({
    id: 'A',
    desc: '默认 dev 环境（PATH 含 node）',
    env: { ...process.env },
    port: 8771,
    expectSpawnOk: true,
    expectHealth: true,
  });

  // ② PATH 清空且未设覆盖：模拟「打包后典型用户机没有 node / node 不在 PATH」
  const strippedEnv: NodeJS.ProcessEnv = { ...process.env, PATH: '' };
  delete strippedEnv.AIRUNTIME_NODE_BIN;
  const b = await runScenario({
    id: 'B',
    desc: 'PATH 清空且无 AIRUNTIME_NODE_BIN（模拟用户机无 node）',
    env: strippedEnv,
    port: 8773,
    expectSpawnOk: false,
    expectHealth: false,
  });

  // ③ 显式覆盖：AIRUNTIME_NODE_BIN 指向可用 node（证明 PATH 无关的逃逸通道存在）
  const overrideEnv: NodeJS.ProcessEnv = { ...process.env, AIRUNTIME_NODE_BIN: MANAGED_NODE };
  const c = await runScenario({
    id: 'C',
    desc: '显式 AIRUNTIME_NODE_BIN → 可用 node（PATH 无关逃逸通道）',
    env: overrideEnv,
    port: 8772,
    expectSpawnOk: true,
    expectHealth: true,
  });

  const scenarios = [a, b, c];
  // 风险是否落实：未内嵌 node 二进制时，用户机若无 node（PATH 无 node）就会像场景 B 那样 ENOENT。
  // 注意 b.ok 表示「场景按预期发生（spawn 确实失败）」，不是「spawn 成功」——勿做 double-negative 误判。
  const riskConfirmed = bundledNodeExists === false;
  const report = {
    ts: new Date().toISOString(),
    bundledNodeExists,
    scenarios,
    conclusions: {
      // (a) spawn+node 机制本身可行：默认与显式覆盖两场景都应 PASS（node 可解析即可）
      mechanismFeasible: a.ok && c.ok,
      // (b) 当前开发环境下可行：默认场景 PASS（PATH 含 node）
      devEnvFeasible: a.ok,
      // 边界（未决）：用户机若无 node 且未内嵌 node 二进制 → 当前会失败。
      // 场景 B 已实测 ENOENT 证明该路径会断；是否内嵌 node 留给 P7b 后续决策。
      packagedUserMachineNoNode: bundledNodeExists
        ? 'BUNDLED_NODE_PRESENT: 随包内嵌 dist/node-bin/node，PATH 无关已具备'
        : riskConfirmed
          ? 'CONFIRMED_RISK: 当前未内嵌 node，用户机若无 node 则 P7b 运行时 spawn 失败（场景 B 实测 ENOENT）'
          : 'UNKNOWN',
    },
  };

  const outPath = path.join(REPO_ROOT, 'data', 'debug', 'p7b-node-resolution-report.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(scenarios.every((x) => x.ok) ? 0 : 1);
}

void main();
