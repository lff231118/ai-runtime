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
  private browser!: Browser;

  async launch(opts: BrowserManagerOptions = {}): Promise<Browser> {
    const proxyServer = resolveProxy(opts.proxy);
    this.browser = await chromium.launch({
      headless: opts.headless ?? true,
      args: opts.stealth ? ['--disable-blink-features=AutomationControlled'] : [],
      ...(proxyServer
        ? { proxy: { server: proxyServer, bypass: opts.proxyBypass ?? DEFAULT_BYPASS } }
        : {}),
    });
    if (proxyServer) console.log(`[browser] 代理已启用：${proxyServer}`);
    return this.browser;
  }

  get instance(): Browser {
    if (!this.browser) throw new Error('Browser not launched. Call launch() first.');
    return this.browser;
  }

  /** 创建带 storageState 的上下文（Session 持久化恢复） */
  async newContext(storageState?: string): Promise<BrowserContext> {
    const ctx = await this.browser.newContext({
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
    await this.browser?.close();
  }
}

/** 返回某 Provider 的 storageState 文件路径（data/sessions/{provider}.json） */
export function sessionPath(provider: string): string {
  if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  return path.join(SESSIONS_DIR, `${provider}.json`);
}
