// P7b 坑1 — node 可执行解析（独立模块，不依赖 electron，供 main.ts 与调试 harness 共用）。
//
// 解析优先级：
//   ① 显式覆盖 AIRUNTIME_NODE_BIN（调试/CI 可用）；
//   ② 随包 asarUnpack 的 node（dist/node-bin/node[.exe]，构建期复制 → 自包含，不依赖用户机 PATH）；
//   ③ 退回系统 PATH 上的 node（开发机通常具备）。
//
// 抽成独立模块是为了让 src/debug/verify-p7b-node-resolution.ts 能直接 import 真函数做 PATH
// 边界验证，而非复制一份逻辑（复制会测不到真实代码）。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// 本模块在 dist/gui/node-resolve.js，上溯两级即仓库根（与 main.ts 的 REPO_ROOT 一致）。
const REPO_ROOT = path.resolve(__dirname, '..', '..');

export function resolveNodeBin(): string {
  if (process.env.AIRUNTIME_NODE_BIN) return process.env.AIRUNTIME_NODE_BIN;
  const bundled = path.join(REPO_ROOT, 'dist', 'node-bin', process.platform === 'win32' ? 'node.exe' : 'node');
  if (fs.existsSync(bundled)) return bundled;
  return 'node';
}

export const NODE_BIN_BUNDLED_PATH = path.join(REPO_ROOT, 'dist', 'node-bin', process.platform === 'win32' ? 'node.exe' : 'node');
