import * as http from 'node:http';
import { RuntimeCore } from '../core/RuntimeCore.js';
import { SessionWatcher, SessionStatus } from '../session/SessionWatcher.js';
import type { SettingsPatch } from '../config/settings.js';
import { deriveLogType } from './logType.js';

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
  // 按 provider 单实例去重：多个 SSE 连接共享同一个 watcher / 同一个 context（§9 决策项 3）
  private providerWatchers = new Map<string, SessionWatcher>();
  // Step 4 ②：登录状态 map，经 SSE 推给 GUI（替代 /login 原 fire-and-forget 无反馈）。
  private loginStatus = new Map<string, 'idle' | 'in_progress' | 'done' | 'error'>();
  // 各 provider 最近一次实时探测结果（live 维度）；未探测时为 undefined → 乐观聚合
  private liveStatus = new Map<string, SessionStatus>();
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
    this.providerWatchers.forEach((w) => w.stop());
    this.providerWatchers.clear();
    this.liveStatus.clear();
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
        // 走三态聚合（§9 决策项 2）：与 status SSE 用同一套枚举，消除两处语义不一致
        return this.json(
          res,
          this.core.providerNames.map((name) => ({
            name,
            status: this.aggregateStatus(name),
          })),
        );
      }
      if (method === 'POST' && path === '/api/control/start') {
        // 常驻浏览器必须 headed：claude 等反爬强的站点在 headless 下不渲染输入框
        // （openNewChat 等 div[contenteditable] 30s 超时）；已验证通过的 claude 路径
        // test-dual-track.ts:357 即 {headless:false, stealth:true}。本地桌面 runtime 可接受常驻可见窗口。
        // Step 3：offscreen 由 GUI 经 body 传入（真实 headed 但屏幕外，见 docs/p5-step3-plan.md）。
        // 单实例守卫：浏览器已在跑则不重复 launch（避免泄漏旧实例、保持单 browser 实例契约）。
        // 行为变更（2026-08-25，P0-3）：Agent 后台调用场景默认静默——空 body 即 offscreen=true；
        //   仅显式传 {"offscreen": false} 才可见（调试用）。旧版默认可见（offscreen=false）。
        //   GUI 始终显式传值（renderer.ts:300），不受此默认值影响。
        const body = await this.readJson(req);
        const offscreen = body.offscreen !== false;
        const wasRunning = this.core.isBrowserRunning;
        if (!wasRunning) {
          await this.core.start({ headless: false, offscreen });
          console.log(`[airuntime] control/start：浏览器已启动（offscreen=${offscreen}）`);
        } else {
          console.log(`[airuntime] control/start：浏览器已在运行，跳过重复启动（offscreen 本次忽略）`);
        }
        // Step 3 核心修复：start 成功后主动重连 watcher + 广播含 browserRunning 的快照，
        // 消除「旧 SSE 连接在按启前建立、按启后不重连 watcher」的 Gap（旧连接无需关窗重开即恢复）。
        await this.ensureWatchers();
        this.broadcastStatus();
        const result = { ok: true, browserRunning: this.core.isBrowserRunning };
        console.log(`[airuntime] control/start 完成：返回 ${JSON.stringify(result)}`);
        return this.json(res, result);
      }
      if (method === 'POST' && path === '/api/control/stop') {
        // Step 3：先清悬空 watcher（旧实现不清，stop 后 watcher 持失效 ctx 仍周期性探测）。
        console.log(`[airuntime] control/stop：收到停止请求`);
        this.providerWatchers.forEach((w) => w.stop());
        this.providerWatchers.clear();
        this.liveStatus.clear();
        await this.core.stop();
        // 广播含 browserRunning:false 的快照，GUI 按钮自动回「启」。
        this.broadcastStatus();
        const result = { ok: true, browserRunning: this.core.isBrowserRunning };
        console.log(`[airuntime] control/stop 完成：返回 ${JSON.stringify(result)}`);
        return this.json(res, result);
      }
      if (method === 'GET' && path === '/api/settings') {
        // Step 5：聚合有效值 + source provenance + pendingRestart（core.getSettings 含 proxy/captureMode/debug）
        return this.json(res, this.core.getSettings());
      }
      if (method === 'PUT' && path === '/api/settings') {
        // Step 5：分类处理（captureMode/debug 热生效；proxy 仅持久化+标 pendingRestart，不自动重启）
        const patch = (await this.readJson(req)) as SettingsPatch;
        const r = this.core.applySettings(patch);
        return this.json(res, r);
      }
      if (method === 'POST' && path === '/api/settings/restart') {
        // Step 5 §4.4：应用新代理并重启 browser（用户触发，非 PUT 自动）。
        // 顺序 stop→start（start 合并 settings.proxy）→ 清 pending→ 重连 watcher→ 广播。
        console.log(`[airuntime] settings/restart：收到代理重启请求`);
        await this.core.applyProxyAndRelaunch();
        await this.ensureWatchers();
        this.broadcastStatus();
        const result = { ok: true, browserRunning: this.core.isBrowserRunning };
        console.log(`[airuntime] settings/restart 完成：${JSON.stringify(result)}`);
        return this.json(res, result);
      }

      // 轻量探测：手动刷新某 provider 登录态（调 watcher.checkOnce，不真发 prompt、不开发新浏览器）。
      // 与「在线状态栏」的「刷新登录态」按钮对应；浏览器未启动则无 watcher 可用，明确报错而非静默。
      const refreshMatch = path.match(/^\/api\/providers\/(.+)\/refresh$/);
      if (method === 'POST' && refreshMatch) {
        const name = decodeURIComponent(refreshMatch[1]);
        if (!this.core.isBrowserRunning) {
          return this.json(res, 200, { ok: false, code: 'BROWSER_NOT_STARTED' });
        }
        try {
          const watcher = await this.getOrCreateWatcher(name);
          if (!watcher) {
            return this.json(res, 200, { ok: false, code: 'WATCHER_UNAVAILABLE' });
          }
          const status = await watcher.checkOnce();
          this.liveStatus.set(name, status);
          this.broadcastStatus(); // 探测结果经快照推回 GUI 三态
          console.log(`[airuntime] 手动刷新 ${name} 登录态探测：${status}`);
          return this.json(res, { ok: true, status });
        } catch (e) {
          return this.json(res, 200, {
            ok: false,
            code: 'REFRESH_FAILED',
            message: String(e).split('\n')[0],
          });
        }
      }

      const loginMatch = path.match(/^\/api\/providers\/(.+)\/login$/);
      if (method === 'POST' && loginMatch) {
        const name = decodeURIComponent(loginMatch[1]);
        const body = await this.readJson(req);
        // Step 4 ②④：转发 loginTimeoutMs + 记 loginStatus（GUI 据此显示进度/结果，替代纯 fire-and-forget）。
        this.setLoginStatus(name, 'in_progress');
        void this.core
          .login(
            name,
            {
              timeoutMs:
                typeof body.loginTimeoutMs === 'number' ? body.loginTimeoutMs : undefined,
              debug: body.debug === true,
            },
            // ① 保存完成 → 回写常驻 watcher 生命周期（重建 ctx 应用新 storageState）
            (n) =>
              void this.providerWatchers
                .get(n)
                ?.reloadContext()
                .catch((e) =>
                  console.warn(
                    `[airuntime] 登录后 watcher 重载失败 ${n}：${String(e).split('\n')[0]}`,
                  ),
                ),
          )
          .then(() => this.setLoginStatus(name, 'done'))
          .catch((e) => {
            this.setLoginStatus(name, 'error');
            console.warn(`[airuntime] login ${name} 出错：${String(e).split('\n')[0]}`);
          });
        return this.json(res, {
          ok: true,
          started: true,
          note: '浏览器已打开，请手动登录；自动检测或点「我已登完·保存」',
        });
      }

      const confirmMatch = path.match(/^\/api\/providers\/(.+)\/login\/confirm$/);
      if (method === 'POST' && confirmMatch) {
        const name = decodeURIComponent(confirmMatch[1]);
        // Step 4 ③：强制保存兜底——交给 Core 复用 login() 活动 ctx 校验（详见 RuntimeCore.confirmLogin）。
        // 校验通过则 login() 内部已保存并触发 watcher 重载（onSaved），此处无需重复 reload。
        const r = await this.core.confirmLogin(name);
        return this.json(res, r);
      }

      const runMatch = path.match(/^\/api\/providers\/(.+)\/run$/);
      if (method === 'POST' && runMatch) {
        const name = decodeURIComponent(runMatch[1]);
        const body = await this.readJson(req);
        const runStart = Date.now();
        const promptLen = String(body.prompt ?? '').length;
        // 调用级日志（核心缺口补丁：外部 Agent 经 HTTP 发的 /run 之前完全无落盘，
        // 导致复验时无法核对调用轨迹，见 2026-08-26 评审）。
        console.log(`[run] provider=${name} prompt_len=${promptLen} started`);
        try {
          const exec = await this.core.run(name, String(body.prompt ?? ''), {
            loginTimeoutMs: typeof body.loginTimeoutMs === 'number' ? body.loginTimeoutMs : undefined,
            debug: body.debug === true,
          });
          const elapsed = Date.now() - runStart;
          // truncated 透传：调用方据此前缀区分「正常收尾」vs「硬上限兜底截断」（呼应硬性要求①）
          console.log(`[run] provider=${name} ok=true elapsed=${elapsed}ms truncated=${exec.truncated ?? false}`);
          return this.json(res, { ok: true, markdown: exec.markdown, truncated: exec.truncated ?? false });
        } catch (e) {
          // P1 结构化错误（2026-08-25 实测）：原先 /run 失败只抛 500 或空 markdown，调用方无法区分。
          // 现在统一返回 { ok:false, code, message }，让 agent 能据此决策（而非误以为服务宕机）。
          const elapsed = Date.now() - runStart;
          const msg = String((e as Error)?.message ?? e).split('\n')[0];
          const code = /not launched/i.test(msg)
            ? 'BROWSER_NOT_STARTED'
            : /Target page|context or browser has been closed|已关闭|login|登录/i.test(msg)
              ? 'SESSION_INVALID'
              : 'RUN_FAILED';
          console.log(`[run] provider=${name} ok=false elapsed=${elapsed}ms code=${code}`);
          // 登录态失效 → 把该 provider 标 offline，使 /api/providers 不再虚假报 online（消除「假在线」）。
          if (code === 'SESSION_INVALID') {
            this.liveStatus.set(name, 'offline');
            this.broadcastStatus();
          }
          return this.json(res, 200, { ok: false, code, message: msg, provider: name });
        }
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

    // ① 初始快照：连接建立即推全量三态 + browserRunning（§9 决策项 1），
    //    消费端无需各自 REST 兜底，且单 SSE 即可驱动「启/停」按钮状态机。
    //    captureMode 一并带入（只读徽标用，来自 core.getSettings）。
    res.write(`data: ${JSON.stringify(this.buildSnapshotPayload())}\n\n`);

    // ② Step 3：统一 watcher 重连入口，取代内联循环。浏览器未启动时 ensureWatchers
    //    静默返回（不再刷 watchSession 启动失败.warn）；start 后由 control/start 主动调用恢复。
    void this.ensureWatchers();
  }

  /**
   * Step 3 核心：统一 watcher 重连入口（取代各处的内联循环）。
   * - 仅在浏览器已运行时尝试；未启动静默返回（不再刷 watchSession 启动失败.warn，消除 Step 2 真机噪音）。
   * - 已存在的 watcher 跳过（单实例去重，§9 决策项 3）。
   * - 统一调用点：①新 SSE 连接（openStatusStream）②control/start 成功 ③（stop 后由下一次 start 触发）；
   *   保证「启之前建立的旧 SSE 连接」在按启后自动恢复实时探测，无需关窗重开。
   */
  private async ensureWatchers(): Promise<void> {
    if (!this.core.isBrowserRunning) return;
    for (const name of this.core.providerNames) {
      if (this.providerWatchers.has(name)) continue;
      try {
        const watcher = await this.core.watchSession(name, (status: SessionStatus) => {
          this.liveStatus.set(name, status);
          this.broadcastStatus();
        });
        this.providerWatchers.set(name, watcher);
      } catch (e) {
        // 仅「浏览器未启动」这一种预期常态走上层早返回静默；到达此处说明 isBrowserRunning
        // 已为 true 却仍失败（session 文件损坏 / 探测逻辑异常 / 页面结构变化），属真实 bug，必须可见。
        console.warn(
          `[airuntime] watchSession ${name} 启动失败（浏览器已运行，疑似 session 文件损坏或探测逻辑异常）：${String(e).split('\n')[0]}`,
        );
      }
    }
  }

  /** 构造全量三态快照（初始 / 广播复用同一份，消除两处构造漂移） */
  private buildSnapshotPayload(): {
    type: 'snapshot';
    browserRunning: boolean;
    // live / failStreak 为新增的探测细节（可选字段，向后兼容）：三态聚合把 unknown 乐观映射为
    // online（防误报过期），不暴露底层状态则 GUI 无法分辨「真在线」与「探测一直失败」。
    providers: {
      name: string;
      status: 'never_logged_in' | 'online' | 'expired';
      live?: 'online' | 'offline' | 'unknown';
      failStreak?: number;
    }[];
    loginStatus: Record<string, string>;
    captureMode: Record<string, { value: string; source: string }>;
  } {
    const providers = this.core.providerNames.map((name) => ({
      name,
      status: this.aggregateStatus(name),
      // 底层 live 状态与连续失败次数：供 GUI 在「连续探测失败」时改显黄点，
      // 补齐 unknown 被乐观映射成 online 后无从分辨的盲区（gemini 风控场景）。
      live: this.liveStatus.get(name) ?? 'unknown',
      failStreak: this.providerWatchers.get(name)?.probeFailStreak ?? 0,
    }));
    return {
      type: 'snapshot',
      browserRunning: this.core.isBrowserRunning,
      providers,
      loginStatus: Object.fromEntries(this.loginStatus),
      captureMode: this.core.getSettings().captureMode,
    };
  }

  /** 向所有 SSE 连接广播当前全量三态快照（初始 / 变化时复用） */
  private broadcastStatus(): void {
    const payload = `data: ${JSON.stringify(this.buildSnapshotPayload())}\n\n`;
    this.statusClients.forEach((c) => c.write(payload));
  }

  /**
   * 取某 provider 的 watcher：已存在直接返回；不存在且浏览器在跑则按需创建（轻量探测前置）。
   * 创建即接入周期探测（core.watchSession 内部 start），使该 provider 后续自动翻三态。
   */
  private async getOrCreateWatcher(name: string): Promise<SessionWatcher | null> {
    const existing = this.providerWatchers.get(name);
    if (existing) return existing;
    if (!this.core.isBrowserRunning) return null;
    try {
      const watcher = await this.core.watchSession(name, (status: SessionStatus) => {
        this.liveStatus.set(name, status);
        this.broadcastStatus();
      });
      this.providerWatchers.set(name, watcher);
      return watcher;
    } catch {
      console.warn(`[airuntime] 刷新前创建 ${name} watcher 失败（疑似 session 文件损坏或探测异常）`);
      return null;
    }
  }

  /** Step 4 ②：更新某 provider 登录状态并广播（GUI 按钮据此反馈进度/结果） */
  private setLoginStatus(name: string, s: 'idle' | 'in_progress' | 'done' | 'error'): void {
    this.loginStatus.set(name, s);
    this.broadcastStatus();
  }

  /**
   * 三态聚合（§9 决策项 2 + unknown 映射规则）：文件是否存在 × 实时探测结果。
   * - 文件不存在 → never_logged_in
   * - 文件存在 + 探测 offline（明确跳登录页）→ expired
   * - 文件存在 + 探测 online → online
   * - 文件存在 + 探测 unknown / 尚未探测（undefined）→ 乐观 online（不把"没探测完"当失效）
   * 内部 SessionWatcher 的 live 维度（online/offline/unknown）原样透传，三态仅在 HTTP 层聚合。
   */
  private aggregateStatus(name: string): 'never_logged_in' | 'online' | 'expired' {
    if (!this.core.isLoggedIn(name)) return 'never_logged_in';
    const live = this.liveStatus.get(name);
    if (live === 'offline') return 'expired';
    return 'online';
  }

  private broadcastLog(level: 'log' | 'warn' | 'error', args: unknown[]): void {
    const line = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
    // 结构化推送：除 level/line 外附 type（语义分类，来自 deriveLogType）与 ts（Core 侧时间戳），
    // 供 GUI 操作日志栏按 type 过滤 + 展示时序，无需客户端重新解析前缀。
    const payload = `data: ${JSON.stringify({
      level,
      line,
      type: deriveLogType(line, level),
      ts: Date.now(),
    })}\n\n`;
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
