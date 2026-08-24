// P5 Step 1 — Electron 主进程：建窗口 + 连/起 Core 子进程 + 端口单实例复用。
//
// 边界纪律（docs/p5-gui-architecture.md §8.1）：本文件纯新增，零碰 RuntimeCore /
// BrowserManager / RuntimeHttpServer 核心。只通过 HTTP 端点与 Core 通信。
//
// 端口策略（docs/decisions-log.md §8）：固定 127.0.0.1:8787，单实例复用。
//   - 先 fetch /api/health：200 → 复用已跑 Core；ECONNREFUSED → 本进程 spawn `airuntime serve --port 8787`。
//   - 重复起 serve 遇 EADDRINUSE 视为「Core 已在别处跑」，直接报错退出，不静默复用。

import { app, BrowserWindow, ipcMain } from 'electron';
import * as fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

// ESM 产物下无 __dirname / __filename；手动提供（electron 主进程入口为 ESM）。
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 8787;
const HEALTH_URL = `http://127.0.0.1:${PORT}/api/health`;
// 路径基于仓库根（dist/gui/main.js 上溯两级），统一走编译产物，避免依赖 process.cwd()。
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVE_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx.cmd');
const SERVE_ENTRY = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');
// P7：GUI 运行事件自动落盘（验收日志，gitignored，供 workbuddy 直接读取，免去人工贴报告）。
const GUI_DEBUG_DIR = path.join(REPO_ROOT, 'data', 'debug');
const GUI_EVENT_LOG = path.join(GUI_DEBUG_DIR, 'gui-events.log');

let coreChild: ChildProcess | null = null;
let mainWindow: BrowserWindow | null = null;

async function pingHealth(timeoutMs = 1500): Promise<boolean> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(HEALTH_URL, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false; // ECONNREFUSED / 超时 → 视为没起
  } finally {
    clearTimeout(t);
  }
}

async function waitForHealth(maxMs = 15000, intervalMs = 300): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await pingHealth()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

async function connectOrSpawnCore(): Promise<{ reused: boolean }> {
  if (await pingHealth()) {
    return { reused: true }; // 复用已跑 Core（CLI 起的或上次没关的）
  }
  // 起自己的 Core 子进程（headed 浏览器由 control/start 触发，不在 Step 1）
  coreChild = spawn(SERVE_BIN, [SERVE_ENTRY, 'serve', '--port', String(PORT)], {
    stdio: 'inherit',
    env: process.env,
    shell: true, // Windows 下 spawn .cmd 必须走 shell，否则 EINVAL（Node 不能直跑 .cmd）
  });
  coreChild.on('error', (err) => {
    console.error('[gui] Core 子进程启动失败:', err);
  });
  coreChild.on('exit', (code) => {
    if (code !== null && code !== 0) {
      console.warn(`[gui] Core 子进程退出，code=${code}`);
    }
    coreChild = null;
  });
  const ok = await waitForHealth();
  if (!ok) {
    throw new Error('Core 子进程已 spawn，但 /api/health 在超时内未就绪');
  }
  return { reused: false };
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 880,
    height: 640,
    webPreferences: {
      preload: path.resolve(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  void mainWindow.loadFile(path.resolve(__dirname, 'index.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// 渲染层脚本可能尚未执行，立即 send 会丢消息；用 did-finish-load 兜底重发，确保连通状态必达。
function pushStatus(payload: unknown): void {
  if (!mainWindow) return;
  const send = () => {
    if (mainWindow) mainWindow.webContents.send('core:status', payload);
  };
  if (mainWindow.webContents.isLoading()) {
    mainWindow.webContents.once('did-finish-load', send);
  }
  send();
}

async function main(): Promise<void> {
  await app.whenReady();
  // P7：每次 GUI 启动开一个新 session 段（供 verify 脚本只分析最近一次验收）。
  try {
    fs.mkdirSync(GUI_DEBUG_DIR, { recursive: true });
    fs.appendFileSync(GUI_EVENT_LOG, JSON.stringify({ ts: new Date().toISOString(), kind: 'session', event: 'start' }) + '\n');
  } catch {
    /* 忽略 */
  }
  createWindow();

  // GUI 启动即尝试连 / 起 Core，并把连通状态推给渲染层。
  let result: { reused: boolean };
  try {
    result = await connectOrSpawnCore();
  } catch (err) {
    console.error('[gui] Core 连接/拉起失败:', err);
    pushStatus({
      connected: false,
      error: String(err instanceof Error ? err.message : err),
    });
    return;
  }

  pushStatus({
    connected: true,
    reused: result.reused,
    port: PORT,
  });
}

app.on('window-all-closed', () => {
  // 关闭 GUI 窗口即退出 app（用户预期：关窗 = 结束会话，终端 B 应返回）。
  // 若本 GUI 自行拉起了 Core 子进程（场景 B），cleanup() 一并结束，避免孤儿；
  // 若复用外部 Core（终端 A 起的，场景 A），coreChild 为 null，cleanup 无副作用，外部 Core 不受影响。
  cleanup();
  app.quit();
});

ipcMain.on('core:ping', async (event) => {
  const alive = await pingHealth();
  event.sender.send('core:status', { connected: alive, port: PORT });
});

// P7：渲染层经此通道把 GUI 操作/状态事件落盘到 gui-events.log（fire-and-forget，写入失败不影响 GUI）。
ipcMain.on('gui:log-event', (_event, entry: unknown) => {
  try {
    fs.mkdirSync(GUI_DEBUG_DIR, { recursive: true });
    const base = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : { msg: String(entry) };
    fs.appendFileSync(GUI_EVENT_LOG, JSON.stringify({ ts: new Date().toISOString(), ...base }) + '\n');
  } catch {
    /* 日志写入失败不应影响 GUI 主流程 */
  }
});

// 进程退出时清理：若本 GUI 拉起了 Core 子进程，一并结束，避免孤儿。
function cleanup(): void {
  if (coreChild) {
    coreChild.kill();
    coreChild = null;
  }
}
process.on('SIGINT', () => {
  cleanup();
  app.quit();
});
process.on('SIGTERM', () => {
  cleanup();
  app.quit();
});

void main();
