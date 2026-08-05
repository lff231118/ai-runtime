import { ProviderConfig } from './base.js';
import { BaseWebChatAdapter } from './BaseWebChatAdapter.js';
import { CHATGPT_PROTOCOL } from '../network/protocols.js';

/**
 * ChatGPT 适配器。
 * 选择器于 2026-07-31 由 src/debug/inspect.ts 实跑侦察得到（chatgpt.json 登录态已保存）：
 *   - 输入框：div[contenteditable="true"][role="textbox"]（ProseMirror，contenteditable 写入 OK）
 *   - 发送：[data-testid="send-button"]（稳定，inspect 自动发现并点击成功；缺失则回退 Enter）
 *   - 复制：[data-testid="copy-turn-action-button"]（aria=复制消息/复制回复，每条 AI 回复一行，.last() 取最后一条）
 *   - 回复容器：div.markdown.prose（"北京是..." 承载 AI 回复，.last() 取最后一条；早期 [role="article"] 已失效，articleCount=0）
 *   - 停止：侦察时扫描不到可见停止按钮（发送太快已完成），保留 [data-testid="stop-button"] 作信号 A，缺失自动降级信号 B
 */
const CONFIG: ProviderConfig = {
  name: 'chatgpt',
  homeUrl: 'https://chatgpt.com',
  newChatUrl: 'https://chatgpt.com/?model=auto',
  inputSelector: 'div[contenteditable="true"][role="textbox"]',
  inputType: 'contenteditable',
  inputSelectorCandidates: ['div[contenteditable="true"]', 'textarea'],
  // 信号 A：停止生成按钮（侦察时多为已完成态未捕获，缺失则降级信号 B）
  stopButtonSelector: '[data-testid="stop-button"]',
  // 发送按钮（比依赖 Enter 更稳）
  sendButtonSelector: '[data-testid="send-button"]',
  // 复制按钮 + 剪贴板主路径（稳定，data-testid 明确）
  copyButtonSelector: '[data-testid="copy-turn-action-button"]',
  // 回复容器（信号 B 监听对象 + DOM 兜底提取对象）
  responseContainerSelector: 'div.markdown.prose',
  // 水合等待窗口，避免 React 未挂监听时写入空消息
  readyDelayMs: 2000,
  loginUrl: 'https://chatgpt.com/auth',
  protocol: CHATGPT_PROTOCOL,
  // Step 4 灰度：chatgpt 翻 primary（网络文本权威）。
  // 配套清洗见 CHATGPT_PROTOCOL：contentExtractor 路径守卫 + chatgptCleanup 注解/引用残片清洗
  // + 机器键守卫(aspect_ratio/prompt_image)。纯文本与自发加图场景均已真机验证：netText 干净、实体零误伤。
  captureMode: 'primary',
};

export class ChatGptAdapter extends BaseWebChatAdapter {
  readonly name = CONFIG.name;
  readonly config = CONFIG;
}

