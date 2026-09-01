/**
 * Context 级别响应监听器（提案 §1.2 / §2.1）。
 *
 * 不在每个 page 上单独挂，而是挂到 BrowserContext：
 *   - 新增 Provider 只需注册 URL 匹配规则 + protocol 配置，不重复接线；
 *   - P6 多 Provider 并行时，每个 Provider 独立 context，`context.on('response')` 天然只看本 context 流量。
 *
 * 匹配策略（并发安全，提案 §2.1）：
 *   host + pathname 正则 + POST + 跨匹配响应「累积」正文。
 * 挂监听时机必须早于 sendPrompt（captureResponse 内部先 attach 再发送），避免竞态丢失首响应。
 *
 * 捕获实现：Playwright 原生 `context.on('response')` + `response.body()`（原始 Buffer 显式按 UTF-8 解码，
 * 对 fetch/xhr 一视同仁，已实测，见提案 §5）。**不用**页面内 monkey-patch，**不用** CDP Fetch 域。
 * 编码策略：不依赖 Playwright 按 Content-Type charset 自动探测（claude 的 text/event-stream 缺/错 charset
 * 时会被当 Latin-1 解码产生 ç–« 类乱码，见 probe-protocol.ts），统一用 Buffer.toString('utf8')。
 * ⚠️ 首字丢失根因已定位为 deepseek 协议解析层（object-v 种子帧被丢弃，见 protocols.ts），
 *    与「读 body 时机」无关 —— 故此处保持简单的内联 `await response.body()`，不做延迟/等关闭读取。
 *
 * ╔═════════════════════════════════════════════════════════════════════════════════╗
 * ║ 2026-08-26 累积修复（翠花实测长文截断 + Claude 代码核对，根因坐实）            ║
 * ║ 旧实现：`matched` 锁定「只取时间窗内第一个匹配响应」→ 续写流后续 POST 响应   ║
 * ║   被 `matched` 拦截丢弃 → 长回复尾部半句丢失（chatgpt/qwen/deepseek/claude）。  ║
 * ║ 反证（parsers.parseSSE）：单 body 内会拼所有 `data:` 行、`[DONE]` 仅 continue  ║
 * ║   不 return → 截断不可能发生在解析层，只能发生在「多个独立 response 事件、    ║
 * ║   后续被 matched 拦截」。故修复形态锁定为单点：跨匹配响应累积，解析层不动。   ║
 * ║ 新实现：去掉 matched 提前 return，改为跨匹配响应累积原始报文；收尾三选一：    ║
 * ║   ① 任一匹配响应体内含 endMarker（如 chatgpt `[DONE]`）→ 立即收尾（正常）；   ║
 * ║   ② 静默窗 SILENT_WINDOW_MS 内无新匹配响应 → 视为收尾（正常，仅无 endMarker  ║
 * ║      协议如 gemini 才走此路；http-sse 协议末批必带 endMarker，故正常路径不    ║
 * ║      依赖静默窗，零额外延迟）；                                              ║
 * ║   ③ 120s 硬上限 RESPONSE_HARD_CAP_MS → 被迫截断兜底，返回已累积文本 +         ║
 * ║      complete=false（诚实标注可能不完整，绝不丢弃已捕获内容）。               ║
 * ║ 硬性要求（Claude 审评）：① 区分「完整收尾」vs「硬超时兜底」两种返回路径；     ║
 * ║   ② 超时兜底返回已累积文本，不空返；③ 累积后 matches() 过滤更敏感，已收紧    ║
 * ║   （见 matches() 注释）。                                                    ║
 * ║ 注：gemini 为 http-json/cumulative/单条持久连接，物理上不存在「第二个响应    ║
 * ║   事件」，此 bug 类型对其不适用；其 14% 丢失为独立根因，须单独 debug harness  ║
 * ║   定位，不在本次累积修复覆盖范围内。                                          ║
 * ╚═════════════════════════════════════════════════════════════════════════════════╝
 */

import { BrowserContext, Response } from 'playwright';
import { ProtocolConfig } from './types.js';
import { parseProtocol, matchesEndMarker } from './parsers.js';
import { decodeBodyBuffer } from './encoding.js';
import { resolveHardCapMs } from '../config/hardCap.js';

/** 单次响应体大小上限（提案 §3：长回复 SSE 累积），超限视为异常中断 */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * 静默窗：最后一个匹配响应后，若 SILENT_WINDOW_MS 内无新匹配响应，视为收尾。
 * 取值说明（呼应 Claude 审评「不要凭经验拍 2.5s」）：
 *   - 正常路径（http-sse 协议：chatgpt `[DONE]` / claude `message_stop` / deepseek `event: close` /
 *     qwen `status:finished`）末批必携带 endMarker → 收尾由 endMarker 驱动，**不受静默窗影响、零额外延迟**。
 *   - 静默窗只在「末批未含 endMarker（异常/协议漂移）」时兜底生效；其值仅决定异常路径多等多久，
 *     不影响正常路径延迟。故此处取保守 5s（远大于实测续流间隔），宁可异常路径多等几秒，
 *     也绝不因窗口过短把正常续写批误判为已结束 → 截断。
 *   - 真机 debug harness（src/debug/measure-chatgpt-stream.ts）会实测续写批间隔，
 *     若确认间隔恒 < N ms，可在此收紧至 N+余量以提升异常路径响应速度。
 */
const SILENT_WINDOW_MS = 5_000;

/**
 * 整体硬上限（呼应 end-to-end-runbook.md §2 与 BaseWebChatAdapter.WAIT_RESPONSE_HARD_CAP_MS）。
 * 从 attach（beginNetworkCapture）起算：到时无论是否收尾，都返回已累积文本并标记 complete=false。
 *
 * 单一解析点 `resolveHardCapMs()`（见 src/config/hardCap.ts）：
 * 优先级 `env AIRUNTIME_HARD_CAP_MS` > `data/settings.json hardCapMs` > 默认 180000。
 * 保留 env 作快速覆盖；新增 settings.json 作为更稳健来源（env 在 UAC 提权链上不继承，
 * 而 settings.json 与 exe 同文件系统，绕开 env 透传不可靠，见 decisions-log §11）。仅测试用，
 * 生产绝不设置，默认 180000 零影响。
 */
const RESPONSE_HARD_CAP_MS = resolveHardCapMs();

/** 累积捕获结果（替代旧版纯 string，承载「完整/截断」区分信号，呼应 Claude 硬性要求①） */
export interface CapturedResult {
  /** 已累积并解析的正文（清洗后） */
  text: string;
  /**
   * true = 正常收尾（命中 endMarker 或静默窗自然到期）；
   * false = 120s 硬上限被迫截断兜底（结果可能不完整）。
   * 调用方/排查者据此可明确分辨这次结果是否可能不完整。
   */
  complete: boolean;
  /** 累积期间匹配到的响应数（调试/debug harness 用；异常偏大可能意味着 matches() 过滤松动，见 matches()） */
  matchedResponses: number;
}

export class ResponseListener {
  private resolved = false;
  private settled = false;
  private accumulatedRaw = '';
  private matchedCount = 0;
  private sawEndMarker = false;
  private silentTimer: ReturnType<typeof setTimeout> | null = null;
  private hardTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly constructTime = Date.now();
  private resolvedBy = 'unset';

  private resolveFn!: (r: CapturedResult) => void;
  private rejectFn!: (err: Error) => void;
  private readonly promise: Promise<CapturedResult>;
  private readonly matchedSignal: Promise<void>;
  private matchedResolveFn!: () => void;

  constructor(private readonly cfg: ProtocolConfig) {
    this.promise = new Promise<CapturedResult>((res, rej) => {
      this.resolveFn = res;
      this.rejectFn = rej;
    });
    this.matchedSignal = new Promise<void>((res) => {
      this.matchedResolveFn = res;
    });
    // 整体硬上限：到时被迫截断兜底（呼应硬性要求②：返回已累积文本，不空返）
    this.hardTimer = setTimeout(() => {
      this.resolvedBy = 'hardTimer';
      this.resolveAccumulated(false);
    }, RESPONSE_HARD_CAP_MS);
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
   * 整个回调包进 async IIFE + try/catch（同旧版，防 unhandled rejection 拖垮共享 Core 进程）。
   */
  private readonly onResponse = (response: Response): void => {
    void (async () => {
      try {
        if (this.resolved || this.settled) return; // 已收尾（含硬超时/失败）→ 不再累积
        if (!this.matches(response)) return;

        const buf = (await response.body()) ?? Buffer.alloc(0);
        const body = decodeBodyBuffer(buf);
        if (body.length > MAX_BODY_BYTES) {
          this.fail(new Error(`response body too large (${body.length} > ${MAX_BODY_BYTES})`));
          return;
        }

        this.matchedCount++;
        this.matchedResolveFn(); // 信号：命中过至少一个匹配响应（供 waitMatched 早期降级判定）
        this.accumulatedRaw += body;

        // 结束标记命中（任一匹配响应体内含 endMarker）→ 立即收尾。
        // 协议保证末批携带 endMarker（chatgpt `[DONE]` 等），故正常路径据此即时完成、不依赖静默窗。
        if (this.cfg.endMarker && matchesEndMarker(body, this.cfg.endMarker)) {
          this.sawEndMarker = true;
          this.resolvedBy = 'endMarker';
          this.resolveAccumulated(true);
          return;
        }

        // 否则（末批未到 / 无 endMarker 协议）→ 重置静默窗，等后续批；
        // 超过 SILENT_WINDOW_MS 无新批则视为收尾（见 SILENT_WINDOW_MS 注释）。
        this.armSilentTimer();
      } catch (err) {
        // 类型 Y（对方真中断 / page 已关闭）：流中途断线 / reset / loadingFailed / response 已失效 → 抛错
        this.fail(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  };

  /** 静默窗：每次匹配响应后重置；超时无新批则视为收尾 */
  private armSilentTimer(): void {
    if (this.silentTimer) clearTimeout(this.silentTimer);
    this.silentTimer = setTimeout(() => {
      // 静默窗自然到期：若协议有 endMarker 但始终未见到 → 非正常收尾（可能截断）；
      // 无 endMarker 协议（如 gemini cumulative）→ 视为正常收尾。
      const complete = this.sawEndMarker || !this.cfg.endMarker;
      this.resolvedBy = 'silentWindow';
      this.resolveAccumulated(complete);
    }, SILENT_WINDOW_MS);
  }

  /** 收尾：拼接全部响应体 → 解析一次 → 清洗一次（跨块 token 完整性），resolve 累积结果 */
  private resolveAccumulated(complete: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    console.log(
      `[diag:resolveAccumulated] 触发 by=${this.resolvedBy} complete=${complete} ` +
        `elapsed=${Date.now() - this.constructTime}ms matched=${this.matchedCount} ` +
        `(RESPONSE_HARD_CAP_MS=${RESPONSE_HARD_CAP_MS})`,
    );
    if (this.silentTimer) {
      clearTimeout(this.silentTimer);
      this.silentTimer = null;
    }
    if (this.hardTimer) {
      clearTimeout(this.hardTimer);
      this.hardTimer = null;
    }
    const result = this.peekAccumulated(complete);
    if (!result.complete && result.text.length > 0) {
      // 硬性要求①：截断兜底路径明确告警，调用方/排查者据此知结果可能不完整
      console.warn(
        `[ResponseListener:${typeof this.cfg.host === 'string' ? this.cfg.host : this.cfg.host.source}] ` +
          `120s 硬上限截断兜底：返回已累积 ${result.text.length} 字符 / ${result.matchedResponses} 个匹配响应，` +
          `complete=false（结果可能不完整，非完整收尾）`,
      );
    }
    this.resolveFn(result);
  }

  /** 当前已累积的最佳努力结果（供收尾与软超时复用，避免重复解析逻辑） */
  private peekAccumulated(complete: boolean): CapturedResult {
    let text = '';
    try {
      // 累积层：拼接全部响应体后统一解析一次（skipPostProcess），再清洗一次，
      // 避免分批改写破坏跨块 PUA 注解 token 完整性（chatgpt 内联引用标记）。
      const parsed = parseProtocol(this.cfg, this.accumulatedRaw, { skipPostProcess: true });
      text = parsed.text || '';
      if (this.cfg.postProcess && text) text = this.cfg.postProcess(text);
    } catch {
      // 解析异常也尽力返回已累积原始文本（去控制字符兜底），绝不空返（呼应硬性要求②）
      text = this.accumulatedRaw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]+/g, ' ').slice(0, MAX_BODY_BYTES);
    }
    return { text, complete, matchedResponses: this.matchedCount };
  }

  /** context 关闭兜底：让捕获优雅失败而非永久挂起或被关闭后的延迟事件击中已销毁对象 */
  private readonly onContextClose = (): void => {
    this.fail(new Error('BrowserContext closed before response captured'));
  };

  private fail(err: Error): void {
    if (this.resolved || this.settled) return;
    this.settled = true;
    if (this.silentTimer) {
      clearTimeout(this.silentTimer);
      this.silentTimer = null;
    }
    if (this.hardTimer) {
      clearTimeout(this.hardTimer);
      this.hardTimer = null;
    }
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

    // ⚠️ 累积修复后的过滤精度（呼应 Claude 硬性要求③）：
    // 旧版「只取首个匹配」时，过滤稍宽松代价有限（顶多误取一条无关响应、整体仍受首条约束）；
    // 改为累积所有匹配响应后，任何过滤松动都会把同一 context 内其他 POST（如用户其他操作、
    // preflight、非生成类请求）的正文拼进最终结果。故此处依赖各 protocol 的精确 pathnamePattern
    // （chatgpt 已排除 /prepare、/init 等子路径；claude/deepseek/qwen 均为精确生成端点）。
    // 若实测 matchedResponses 异常偏大（如 > 续写批数），即说明过滤松动，须收严 pathnamePattern 或
    // 增加请求体特征判定，绝不能「反正只取第一个所以差不多就行」。
    return true;
  }

  /**
   * 等待「匹配到候选响应」（不消费监听）。
   * 超时返回 false —— 用于信号 C 早期降级判定：网络层若在探测窗内完全没匹配到流端点
   * （如 chatgpt 协议 pathname 失配），立即降级回 DOM 信号 A/B，避免空等整窗卡死。
   */
  waitMatched(timeoutMs: number): Promise<boolean> {
    const t0 = Date.now();
    if (this.matchedCount > 0) {
      console.log(`[diag:waitMatched] 立即命中 matchedCount=${this.matchedCount} @${Date.now() - t0}ms`);
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const t = setTimeout(() => {
        console.log(
          `[diag:waitMatched] 超时未命中 @${timeoutMs}ms matchedCount=${this.matchedCount} ` +
            `(网络未匹配流端点 → 降级 DOM 路径)`,
        );
        resolve(false);
      }, timeoutMs);
      this.matchedSignal.then(() => {
        clearTimeout(t);
        console.log(`[diag:waitMatched] 命中 @${Date.now() - t0}ms matchedCount=${this.matchedCount}`);
        resolve(true);
      });
    });
  }

  /**
   * 等待响应体读取完成并返回正文（不消费监听）。
   * 监听自身保证在 endMarker / 静默窗 / 120s 硬上限三选一收尾；本方法仅设一个软超时，
   * 超时返回 null（交由上层降级），但**不取消监听**（监听仍可能在之后自然收尾，供 captureAnswer 取完整文本）。
   */
  waitCompleteText(timeoutMs: number): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      const t = setTimeout(() => resolve(null), timeoutMs);
      this.promise.then(
        (r) => {
          clearTimeout(t);
          resolve(r.text && r.text.length > 0 ? r.text : null);
        },
        () => {
          clearTimeout(t);
          resolve(null);
        },
      );
    });
  }

  /**
   * 等待完成并返回累积结果（带软超时）。
   * ⚠️ 不依赖外部 reject：监听自身保证 120s 硬上限内 resolve（截断兜底亦返回已累积文本，呼应硬性要求②）。
   * timeoutMs 仅作「提前返回已累积文本」的软上限（如 shadow 模式 15s 不必等满 120s），
   * 软超时到点返回当前已累积的最佳努力文本（complete=false），**绝不空返、绝不丢弃已捕获内容**。
   * 返回结构含 complete 字段，调用方可据此区分「完整收尾」vs「截断兜底」（呼应硬性要求①）。
   */
  waitForComplete(timeoutMs = RESPONSE_HARD_CAP_MS): Promise<CapturedResult> {
    return new Promise<CapturedResult>((resolve) => {
      let done = false;
      const finish = (r: CapturedResult) => {
        if (!done) {
          done = true;
          resolve(r);
        }
      };
      const t = setTimeout(() => finish(this.peekAccumulated(false)), timeoutMs);
      this.promise.then(
        (r) => {
          clearTimeout(t);
          finish(r);
        },
        () => {
          clearTimeout(t);
          finish(this.peekAccumulated(false));
        },
      );
    });
  }
}
