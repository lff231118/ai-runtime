/**
 * Context 级别响应监听器（提案 §1.2 / §2.1）。
 *
 * 不在每个 page 上单独挂，而是挂到 BrowserContext：
 *   - 新增 Provider 只需注册 URL 匹配规则 + protocol 配置，不重复接线；
 *   - P6 多 Provider 并行时，每个 Provider 独立 context，`context.on('response')` 天然只看本 context 流量。
 *
 * 匹配策略（并发安全，提案 §2.1）：
 *   host + pathname 正则 + POST + 时间窗内「取第一个」匹配响应。
 * 挂监听时机必须早于 sendPrompt（captureResponse 内部先 attach 再发送），避免竞态丢失首响应。
 *
 * 捕获实现：Playwright 原生 `context.on('response')` + `response.body()`（原始 Buffer 显式按 UTF-8 解码，
 * 对 fetch/xhr 一视同仁，已实测，见提案 §5）。**不用**页面内 monkey-patch，**不用** CDP Fetch 域。
 * 编码策略：不依赖 Playwright 按 Content-Type charset 自动探测（claude 的 text/event-stream 缺/错 charset
 * 时会被当 Latin-1 解码产生 ç–« 类乱码，见 probe-protocol.ts），统一用 Buffer.toString('utf8')。
 * ⚠️ 首字丢失根因已定位为 deepseek 协议解析层（object-v 种子帧被丢弃，见 protocols.ts），
 *    与「读 body 时机」无关 —— 故此处保持简单的内联 `await response.body()`，不做延迟/等关闭读取。
 */

import { BrowserContext, Response } from 'playwright';
import { ProtocolConfig } from './types.js';
import { parseProtocol } from './parsers.js';
import { decodeBodyBuffer } from './encoding.js';

/** 单次响应体大小上限（提案 §3：长回复 SSE 累积），超限视为异常中断 */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

export class ResponseListener {
  private matched = false;
  private settled = false;
  private resolveFn!: (text: string) => void;
  private rejectFn!: (err: Error) => void;
  private readonly promise: Promise<string>;
  private readonly matchedSignal: Promise<void>;
  private matchedResolveFn!: () => void;

  constructor(private readonly cfg: ProtocolConfig) {
    this.promise = new Promise<string>((res, rej) => {
      this.resolveFn = res;
      this.rejectFn = rej;
    });
    this.matchedSignal = new Promise<void>((res) => {
      this.matchedResolveFn = res;
    });
  }

  /** 挂到 context（在 sendPrompt 之前调用） */
  attach(context: BrowserContext): void {
    context.on('response', this.onResponse);
    // 防御纵深：context 关闭时摘除监听并失败化，避免关闭后的延迟 response 事件访问已销毁对象
    // （page 跳登录页 / 会话失效时 target page 被关，旧监听访问 response.body() 会抛错），
    // 也避免捕获因 context 关闭而永久挂起——fail 让上层优雅降级回选择器。
    context.on('close', this.onContextClose);
  }

  /** 移除监听，避免泄漏到下一次 capture */
  detach(context: BrowserContext): void {
    context.off('response', this.onResponse);
    context.off('close', this.onContextClose);
  }

  /**
   * 整个回调包进 async IIFE + try/catch。
   * 关键修复（实测崩溃根因）：原先 `response.request().method()` 等语句在 try 之外，
   * page/context 已关闭时同步抛错 → `onResponse` 的 promise 被 Playwright 事件发射器丢弃
   * → unhandled rejection → `triggerUncaughtException` → 整个 Core/HTTP 进程退出。
   * 现在任何异常都收敛为 `fail()`，绝不让单个 provider 的偶发错误拖垮共享服务进程。
   */
  private readonly onResponse = (response: Response): void => {
    void (async () => {
      try {
        if (this.matched || this.settled) return; // 只取时间窗内第一个匹配
        if (!this.matches(response)) return;
        this.matched = true;
        this.matchedResolveFn();

        // 显式 UTF-8 解码原始字节：绕过 Playwright 按 Content-Type charset 的解码（claude 乱码修复）。
        // 首字丢失根因在协议解析层（object-v 种子帧），与读 body 时机无关，故此处直接内联读取即可。
        // decodeBodyBuffer 额外防御 claude 专属的「双重编码」损坏：claude 的 text/event-stream 缺/错
        // charset 时，response.body() 返回的是「干净 UTF-8 被按 CP1252 读一遍再 UTF-8 重编码」的字节，
        // 此处检测到特征即还原（对干净中文/英文/ASCII 是恒等变换，零副作用）。
        const buf = (await response.body()) ?? Buffer.alloc(0);
        const body = decodeBodyBuffer(buf);
        if (body.length > MAX_BODY_BYTES) {
          this.fail(new Error(`response body too large (${body.length} > ${MAX_BODY_BYTES})`));
          return;
        }
        const result = parseProtocol(this.cfg, body);
        if (result.parseError) {
          // 类型 X（我方解析问题）：页面已渲染完整，仍返回尽力文本，交由上层 fallback 判定
          this.resolveFn(result.text);
          return;
        }
        this.resolveFn(result.text);
      } catch (err) {
        // 类型 Y（对方真中断 / page 已关闭）：流中途断线 / reset / loadingFailed / response 已失效 → 抛错
        this.fail(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  };

  /** context 关闭兜底：让捕获优雅失败而非永久挂起或被关闭后的延迟事件击中已销毁对象 */
  private readonly onContextClose = (): void => {
    this.fail(new Error('BrowserContext closed before response captured'));
  };

  private fail(err: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.rejectFn(err);
  }

  private matches(response: Response): boolean {
    let url: URL;
    try {
      url = new URL(response.url());
    } catch {
      return false;
    }
    const hostOk =
      typeof this.cfg.host === 'string' ? url.host === this.cfg.host : this.cfg.host.test(url.host);
    if (!hostOk) return false;
    if (!this.cfg.pathnamePattern.test(url.pathname)) return false;
    // 防御：page/context 已关闭时 response.request() 可能抛错，绝不许漏出成 unhandled rejection
    try {
      if (response.request().method() !== 'POST') return false;
    } catch {
      return false;
    }
    return true;
  }

  /**
   * 等待「匹配到候选响应」（不消费监听）。
   * 超时返回 false —— 用于信号 C 早期降级判定：网络层若在探测窗内完全没匹配到流端点
   * （如 chatgpt 协议 pathname 失配），立即降级回 DOM 信号 A/B，避免空等整窗卡死。
   */
  waitMatched(timeoutMs: number): Promise<boolean> {
    if (this.matched) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), timeoutMs);
      this.matchedSignal.then(() => {
        clearTimeout(t);
        resolve(true);
      });
    });
  }

  /**
   * 等待响应体读取完成并返回正文（不消费监听）。
   * onResponse 内已内联读取并解析完成，流关闭 / 命中 endMarker 即 promise resolve；
   * 超时、被拒、或拿到空文本均返回 null。
   * 空文本视为「网络层解析失效」——信号 C 据此优雅降级回 DOM 信号 A/B，而非采信空答案。
   */
  waitCompleteText(timeoutMs: number): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      const t = setTimeout(() => resolve(null), timeoutMs);
      this.promise.then(
        (text) => {
          clearTimeout(t);
          resolve(text && text.length > 0 ? text : null);
        },
        () => {
          clearTimeout(t);
          resolve(null);
        },
      );
    });
  }

  /** 等待完成（带超时）；超时抛错，由调用方按 §4 判定树决定 fallback 或重试 */
  waitForComplete(timeoutMs = 120_000): Promise<string> {
    if (!timeoutMs || timeoutMs <= 0) return this.promise;
    return Promise.race([
      this.promise,
      new Promise<string>((_, rej) =>
        setTimeout(
          () => rej(new Error(`ResponseListener timeout after ${timeoutMs}ms (未收到结束标记)`)),
          timeoutMs,
        ),
      ),
    ]);
  }
}
