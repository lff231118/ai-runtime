import type { BrowserContext, Page } from 'playwright';
import type { ProtocolConfig } from '../network/types.js';

export type InputType = 'textarea' | 'input' | 'contenteditable';

/** 网络层捕获模式（Step 4 分阶段灰度）：off=不捕获 / shadow=选择器权威(默认) / primary=网络权威 */
export type CaptureMode = 'off' | 'shadow' | 'primary';

export interface ProviderConfig {
  name: string;
  homeUrl: string;
  newChatUrl?: string;
  /** 输入框选择器（textarea / input / contenteditable） */
  inputSelector: string;
  /**
   * 输入框候选选择器（可选，用于登录检测/运行时兜底）。
   * 当主选择器在真实页面命中不到时，依次尝试这些候选，提升健壮性。
   */
  inputSelectorCandidates?: string[];
  inputType: InputType;
  /** 信号 A：停止生成按钮 / 发送按钮（用于回复完成判断） */
  stopButtonSelector?: string;
  /** 回复提取：复制按钮选择器（优先读剪贴板） */
  copyButtonSelector?: string;
  /** 回复容器选择器（信号 B 监听对象 + DOM fallback 提取对象） */
  responseContainerSelector: string;
  /** 发送按钮选择器（可选）：提供则 sendPrompt 填完文本后点击它，比依赖 Enter 更稳 */
  sendButtonSelector?: string;
  /**
   * 页面就绪等待（可选，默认 1500ms）。
   * openNewChat 中「输入框出现」≠「前端框架已水合」——React/Vue 挂上事件监听前写入的文本
   * 只改了 DOM value，组件 state 仍为空，点发送等于发空消息。此处留出水合窗口。
   */
  readyDelayMs?: number;
  /** 登录页 URL 片段，用于在线状态探测判断是否跳登录页 */
  loginUrl?: string;
  /**
   * 网络层监听协议配置（提案 §2.2）。可选：未配置则 captureResponse 走选择器 fallback。
   * 由 src/network/protocols.ts 的 PROTOCOLS 提供，Step 2 才接进各 Provider CONFIG。
   */
  protocol?: ProtocolConfig;
  /**
   * 网络层捕获模式覆盖（Step 4 分阶段灰度）：off | shadow | primary。
   * 不设则回落全局 NETWORK_CAPTURE 环境变量（默认 shadow）；
   * 显式设置后覆盖全局，实现按 provider 灰度翻 primary 而不影响其余 provider。
   */
  captureMode?: CaptureMode;
  /**
   * 发送前强制锁定对话模式（best-effort，绝不影响主流程）。
   * 用途：部分站点（如元宝）把「快速回答 / 深度思考 / 专家模式」偏好持久化进 storageState，
   * 一旦保存登录态时处于非默认模式（如专家模式），之后每次 /run 都继承该模式 → 慢且结构不同 →
   * 易触发 180s 硬上限超时拿不到结果。配置后，sendPrompt 在打字前尝试把模式切回 optionText。
   * - 用可见文本定位模式下拉（不依赖易变 CSS class），仅当页面上能定位到模式标签时才介入；
   * - 当前已是 optionText → 跳过（避免无谓点击/误触）；
   * - 找不到标签 / 点击失败 → 静默跳过（仅 dbg 日志），绝不抛错。
   * 选项文案以各站点真实 UI 为准（元宝：`快速回答` / `深度思考` / `专家模式`）。
   */
  modelPin?: { model?: string; optionText: string };
}

/** 双轨提取结果（Step 2）：.text 为最终应返回的回复，其余字段供 Step 3 验证/调试 */
export interface CaptureAnswerResult {
  text: string;
  /** 权威源：selector=选择器(影子/兜底) / network=网络(主路径) / network-fallback=网络失败回退选择器 */
  source: 'selector' | 'network' | 'network-fallback';
  /** 网络捕获正文（可能为空） */
  netText?: string | null;
  /** 选择器提取正文（兜底源） */
  selText?: string;
  /** 网络 vs 选择器相似度 0~1（shadow 模式记录，Step 3 双轨对照用） */
  similarity?: number;
  /** 网络捕获错误信息（primary 模式回退时发生） */
  netError?: string;
  /**
   * 网络捕获是否「完整收尾」（非截断兜底）。
   * true=正常收尾（命中 endMarker / 静默窗自然到期）；false=180s 硬上限被迫截断兜底（结果可能不完整）。
   * 呼应 2026-08-26 累积修复硬性要求①：让调用方/排查者能区分两种返回路径。
   */
  netComplete?: boolean;
  /**
   * 对外透出字段（统一命名为 truncated，语义直白）：true = 结果可能不完整。
   * 对应 netComplete===false（网络 180s 硬上限被迫截断兜底）。
   * ⚠️ 语义分叉（2026-08-26 评审）：true 可能同时覆盖「硬超时兜底截断」与「网络中断/解析失败」两类，
   * 当前无法从一个布尔字段精确区分具体原因，调用方应统一视为「结果可能不完整，需谨慎/重试」，
   * 不要隐含「true 就等于超时」的简化假设（详见 agent-integration-guide.md §7）。
   */
  truncated?: boolean;
  /** 网络捕获累积期间匹配到的响应数（调试用；异常偏大可能意味着 matches() 过滤松动） */
  netMatchedResponses?: number;
}

export interface WaitOptions {
  /** 整体超时，默认 90000ms */
  timeoutMs?: number;
  /** 覆盖信号 A 选择器 */
  signalASelector?: string;
  /** 信号 B 容忍窗口，默认 1800ms（1.5~2s 无实质变更即判完成） */
  signalBToleranceMs?: number;
  /** 信号 C：网络层 SSE 关闭（最高优先级，需 sendPrompt 前挂监听） */
  useSignalC?: boolean;
}

/**
 * 全项目唯一跨 Provider 复用的核心抽象。
 * P0 之前必须定义清楚（契约先行）。
 */
export interface ProviderAdapter {
  readonly name: string;
  readonly config: ProviderConfig;

  /** 打开新聊天（执行用：导航到新会话并等待输入框就绪） */
  openNewChat(page: Page): Promise<void>;

  /**
   * 仅导航到首页/登录入口，不等待输入框。
   * 用于「首次登录」流程：由用户手动完成登录，login() 轮询 checkSessionValid 检测完成。
   */
  gotoLogin(page: Page): Promise<void>;

  /**
   * 发送 Prompt。
   * 内部判断输入框类型：
   * - textarea / input：page.fill()
   * - contenteditable：CDP Input.insertText 或构造 paste 事件
   */
  sendPrompt(page: Page, prompt: string): Promise<void>;

  /**
   * 等待回复完成。
   * 内部按信号 A/B/C 组合逻辑实现，选择器/阈值可配置。
   */
  waitForResponse(page: Page, opts?: WaitOptions): Promise<void>;

  /**
   * 提取回复。复制按钮 + 剪贴板优先，DOM + turndown fallback。
   */
  extractResponse(page: Page): Promise<string>;

  /**
   * 网络捕获：在 sendPrompt 之前挂 ResponseListener（Step 2）。
   * 配置驱动：仅当 config.protocol 存在且 NETWORK_CAPTURE 非 off 时生效。
   * @param captureModeOverride 可选：由 ExecutionEngine 在 run 开头 snapshot 后传入，
   *        保证单次 run 内 begin/capture 用同一值，杜绝 run 内翻转（Step 5 §4.3）。不传则回落 resolveCaptureMode。
   */
  beginNetworkCapture?(context: BrowserContext, captureModeOverride?: CaptureMode): void;

  /**
   * 双轨提取（Step 2）：网络捕获 + 选择器兜底，按 NETWORK_CAPTURE 模式选权威源。
   * - shadow（默认）：选择器为权威，网络结果仅记录相似度供 Step 3 验证
   * - primary：网络为权威，失败/空则回退选择器
   * - off：等价于 extractResponse
   * @param opts.captureModeOverride 可选：run 开头 snapshot 的 captureMode，保证 run 内一致（Step 5 §4.3）。
   * @returns CaptureAnswerResult（.text 为最终应返回的回复）
   */
  captureAnswer?(
    page: Page,
    context: BrowserContext,
    opts?: { netTimeoutMs?: number; captureModeOverride?: CaptureMode },
  ): Promise<CaptureAnswerResult>;

  /**
   * 释放网络监听（Step 2 健壮性）：detach ResponseListener 并清空 netListener/netCtx。
   * 必须保证「即便 sendPrompt / waitForResponse 抛异常、captureAnswer 未执行」也能清理，
   * 否则泄漏的 listener 会在下一次 execute 重复匹配同一响应并二次调用 response.text()。
   * 由 ExecutionEngine.finally 调用；beginNetworkCapture 开头也会防御性调用一次（处理重复挂监听）。
   */
  disposeNetworkCapture?(): void;

  /**
   * 检查 Session 是否仍然有效（在线状态探测）。
   * 注意：应传入独立的探测用 page，不复用 Execution Engine 的 page 实例。
   */
  checkSessionValid(page: Page): Promise<boolean>;

  /**
   * 登录调试快照（可选）：返回当前页面 URL / 标题 / 输入框候选可见性 / 登录按钮等诊断信息。
   * 仅 --debug 模式下调用，便于在没有 DevTools 的情况下定位选择器。
   */
  debugSessionState?(page: Page): Promise<string>;
}
