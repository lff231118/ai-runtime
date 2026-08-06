import * as http from 'node:http';
import { RuntimeCore } from '../core/RuntimeCore.js';
import { SessionWatcher, SessionStatus } from '../session/SessionWatcher.js';
import { resolveProxy } from '../browser/BrowserManager.js';

export const DEFAULT_PORT = 8787;

/**
 * P6 常驻服务 HTTP 层（薄包装）。
 *
 * 设计边界（见 docs/p5-gui-architecture.md §8.1）：本类**只包一层薄 HTTP 服务**，
 * 所有端点 delegate 现有 RuntimeCore 方法，不碰 RuntimeCore 核心逻辑。
 * 选型 Node 内置 `http`（零新依赖，最贴合「薄包装」语义；SSE 手写约 30 行，可控）。
 */
export class RuntimeHttpServer {
  private server: http.Server | null = null;
  private watchers: SessionWatcher[] = [];
  private statusClients = new Set<http.ServerResponse>();
  private logClients = new Set<http.ServerResponse>();
  private readonly version = '1.0.0';

  constructor(private core: RuntimeCore, private port: number = DEFAULT_PORT) {}

  async listen(): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });

    // logs SSE：包装 console 方法捕获日志行推流（零核心改动；不依赖 console 的 EventEmitter 事件，
    // 因全局 console 实例在部分运行环境下无 on() 方法，包装法最稳）
    const origLog = console.log.bind(console);
    const origWarn = console.warn.bind(console);
    const origError = console.error.bind(console);
    console.log = (...args: unknown[]) => {
      origLog(...args);
      this.broadcastLog('log', args);
    };
    console.warn = (...args: unknown[]) => {
      origWarn(...args);
      this.broadcastLog('warn', args);
    };
    console.error = (...args: unknown[]) => {
      origError(...args);
      this.broadcastLog('error', args);
    };

    await new Promise<void>((resolve) => {
      this.server!.listen(this.port, '127.0.0.1', () => resolve());
    });
    console.log(`[airuntime] HTTP 服务已启动：http://127.0.0.1:${this.port}`);
  }

  async close(): Promise<void> {
    this.watchers.forEach((w) => w.stop());
    this.watchers = [];
    this.statusClients.forEach((c) => c.end());
    this.statusClients.clear();
    this.logClients.forEach((c) => c.end());
    this.logClients.clear();
    if (this.server) {
      await new Promise<void>((r) => this.server!.close(() => r()));
    }
    this.server = null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    try {
      // ---- REST ----
      if (method === 'GET' && path === '/api/health') {
        return this.json(res, {
          ok: true,
          version: this.version,
          browserRunning: this.core.isBrowserRunning,
        });
      }
      if (method === 'GET' && path === '/api/providers') {
        return this.json(
          res,
          this.core.providerNames.map((name) => ({
            name,
            online: this.core.isLoggedIn(name),
            lastChecked: null,
          })),
        );
      }
      if (method === 'POST' && path === '/api/control/start') {
        // 常驻浏览器必须 headed：claude 等反爬强的站点在 headless 下不渲染输入框
        // （openNewChat 等 div[contenteditable] 30s 超时）；已验证通过的 claude 路径
        // test-dual-track.ts:357 即 {headless:false, stealth:true}。本地桌面 runtime 可接受常驻可见窗口。
        await this.core.start({ headless: false });
        return this.json(res, { ok: true, browserRunning: this.core.isBrowserRunning });
      }
      if (method === 'POST' && path === '/api/control/stop') {
        await this.core.stop();
        return this.json(res, { ok: true });
      }
      if (method === 'GET' && path === '/api/settings') {
        return this.json(res, {
          proxy: resolveProxy() ?? null,
          note: 'PUT 热更新将在后续 PR 实现',
        });
      }
      if (method === 'PUT' && path === '/api/settings') {
        return this.json(res, 501, { ok: false, message: 'settings 热更新将在后续 PR 实现' });
      }

      const loginMatch = path.match(/^\/api\/providers\/(.+)\/login$/);
      if (method === 'POST' && loginMatch) {
        const name = decodeURIComponent(loginMatch[1]);
        // fire-and-forget：开 headed 浏览器让用户手动登录，靠自动检测保存；HTTP 场景无 stdin 手动确认
        void this.core
          .login(name)
          .catch((e) => console.warn(`[airuntime] login ${name} 出错：${String(e).split('\n')[0]}`));
        return this.json(res, {
          ok: true,
          started: true,
          note: '浏览器已打开，请手动登录；自动检测或终端回车保存',
        });
      }

      const runMatch = path.match(/^\/api\/providers\/(.+)\/run$/);
      if (method === 'POST' && runMatch) {
        const name = decodeURIComponent(runMatch[1]);
        const body = await this.readJson(req);
        const markdown = await this.core.run(name, String(body.prompt ?? ''), {
          loginTimeoutMs: typeof body.loginTimeoutMs === 'number' ? body.loginTimeoutMs : undefined,
          debug: body.debug === true,
        });
        return this.json(res, { markdown });
      }

      // ---- SSE ----
      if (method === 'GET' && path === '/api/stream/status') {
        return this.openStatusStream(res);
      }
      if (method === 'GET' && path === '/api/stream/logs') {
        this.sseHeaders(res);
        this.logClients.add(res);
        res.on('close', () => this.logClients.delete(res));
        return;
      }

      return this.json(res, 404, { ok: false, error: `not found: ${method} ${path}` });
    } catch (e) {
      return this.json(res, 500, { ok: false, error: String(e).split('\n')[0] });
    }
  }

  private openStatusStream(res: http.ServerResponse): void {
    this.sseHeaders(res);
    this.statusClients.add(res);
    res.on('close', () => this.statusClients.delete(res));

    // 为每个 provider 启动 watch（browser 未启动时 newContext 会抛，忽略；start 后新连接可 watch）
    void (async () => {
      for (const name of this.core.providerNames) {
        try {
          const watcher = await this.core.watchSession(name, (status: SessionStatus) => {
            const payload = `data: ${JSON.stringify({ name, status })}\n\n`;
            this.statusClients.forEach((c) => c.write(payload));
          });
          this.watchers.push(watcher);
        } catch (e) {
          console.warn(
            `[airuntime] watchSession ${name} 启动失败（browser 可能未启动）：${String(e).split('\n')[0]}`,
          );
        }
      }
    })();
  }

  private broadcastLog(level: string, args: unknown[]): void {
    const line = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
    const payload = `data: ${JSON.stringify({ level, line })}\n\n`;
    this.logClients.forEach((c) => c.write(payload));
  }

  private sseHeaders(res: http.ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
  }

  private json(res: http.ServerResponse, statusOrData: number | unknown, data?: unknown): void {
    const status = typeof statusOrData === 'number' ? statusOrData : 200;
    const body = typeof statusOrData === 'number' ? data : statusOrData;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify(body));
  }

  private readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let buf = '';
      req.on('data', (chunk) => (buf += chunk));
      req.on('end', () => {
        try {
          resolve(buf ? JSON.parse(buf) : {});
        } catch (e) {
          reject(e);
        }
      });
      req.on('error', reject);
    });
  }
}
