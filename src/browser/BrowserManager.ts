import { chromium, Browser, BrowserContext } from 'playwright';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSIONS_DIR = path.resolve(__dirname, '../../data/sessions');

export interface BrowserManagerOptions {
  headless?: boolean;
  /** Playwright stealth：规避基础自动化指纹 */
  stealth?: boolean;
  /** 视口 */
  viewport?: { width: number; height: number };
  /**
   * 代理服务器，如 http://127.0.0.1:7897（Clash Verge 混合端口）。
   * 不传则读环境变量 AIRUNTIME_PROXY / HTTPS_PROXY / HTTP_PROXY / ALL_PROXY。
   * 传 'none' 可强制不走代理。
   *
   * 注意：Playwright 自带的 Chromium **不继承 Windows 系统代理设置**，
   * 必须显式传 proxy，否则 gemini 等站点会直连并 ERR_CONNECTION_CLOSED。
   */
  proxy?: string;
  /** 不走代理的域名，逗号分隔。默认放行 localhost 与国内站点 */
  proxyBypass?: string;
  /**
   * 屏幕外启动（headless 仍为 false）：真实 headed 浏览器，但窗口移到屏幕外
   * （`--window-position=-32000,-32000`），满足 claude 等反爬需可见浏览器、但不占用户屏幕。
   * 非真隐藏（任务栏/虚拟桌面仍可见），详见 docs/p5-step3-plan.md §8。
   */
  offscreen?: boolean;
}

/** 默认绕过代理的地址（国内站点直连更稳，避免 Clash 规则绕路） */
const DEFAULT_BYPASS = 'localhost,127.0.0.1,*.local';

/** 解析最终使用的代理地址：显式参数 > 环境变量 > 无 */
export function resolveProxy(explicit?: string): string | undefined {
  if (explicit === 'none') return undefined;
  const raw =
    explicit ||
    process.env.AIRUNTIME_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy;
  if (!raw) return undefined;
  // 允许写成 127.0.0.1:7897（无协议头）
  return /^\w+:\/\//.test(raw) ? raw : `http://${raw}`;
}

/** 统一 Chromium 实例管理（Browser Manager 层） */
export class BrowserManager {
  private browser: Browser | undefined;

  async launch(opts: BrowserManagerOptions = {}): Promise<Browser> {
    const proxyServer = resolveProxy(opts.proxy);
    const args: string[] = [];
    if (opts.stealth) args.push('--disable-blink-features=AutomationControlled');
    if (opts.offscreen) {
      // 真实 headed + 屏幕外：claude 等反爬需可见浏览器，但窗口移到屏幕外不占用户屏幕。
      // 非真隐藏（任务栏/虚拟桌面仍可见），详见 docs/p5-step3-plan.md §8。
      args.push('--window-position=-32000,-32000');
    }
    this.browser = await chromium.launch({
      headless: opts.headless ?? true,
      args,
      ...(proxyServer
        ? { proxy: { server: proxyServer, bypass: opts.proxyBypass ?? DEFAULT_BYPASS } }
        : {}),
    });
    if (proxyServer) console.log(`[browser] 代理已启用：${proxyServer}`);
    if (opts.offscreen) console.log('[browser] 屏幕外启动（offscreen）：真实 headed，窗口移至屏幕外');
    return this.browser;
  }

  get instance(): Browser {
    if (!this.browser) throw new Error('Browser not launched. Call launch() first.');
    return this.browser;
  }

  /** 真实存活检查：Playwright Browser.isConnected() 反映底层子进程是否还在。
   *  用于 isBrowserRunning，避免「已关闭/崩溃后仍谎报 running」导致 GUI 状态机与停按钮卡死。 */
  isConnected(): boolean {
    return this.browser?.isConnected() ?? false;
  }

  /** 创建带 storageState 的上下文（Session 持久化恢复） */
  async newContext(storageState?: string): Promise<BrowserContext> {
    const ctx = await this.instance.newContext({
      storageState,
      viewport: { width: 1280, height: 900 },
      // 授予剪贴板读写权限：ResponseExtractor 主路径靠「点复制按钮 → 读剪贴板」提取 Markdown，
      // 不授权时 navigator.clipboard.readText() 会被拒，只能走 DOM fallback（格式较差）。
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    // tsx(esbuild) 会给传入 page.evaluate 的函数注入 __name 辅助调用，
    // 浏览器端没有该函数会抛 "ReferenceError: __name is not defined"。
    // 用字符串形式注入 shim（字符串不经过 esbuild 转译，绝对安全）。
    await ctx.addInitScript({
      content: 'window.__name = window.__name || function(fn){ return fn; };',
    });
    return ctx;
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = undefined; // 关键：置空，否则 isConnected 无法反映已关闭
    }
  }
}

/** 返回某 Provider 的 storageState 文件路径（data/sessions/{provider}.json） */
export function sessionPath(provider: string): string {
  if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  return path.join(SESSIONS_DIR, `${provider}.json`);
}
