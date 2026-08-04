import { ProviderConfig } from './base.js';
import { BaseWebChatAdapter } from './BaseWebChatAdapter.js';
import { QWEN_PROTOCOL } from '../network/protocols.js';

/**
 * 通义千问（Qwen）适配器。
 * 选择器全部来自 2026-07-31 真实 DOM 侦察（npm run inspect -- --provider qwen 实跑确认），
 * 且已通过端到端 run 验证（剪贴板主路径命中，输出正确 Markdown）：
 *   - 输入框：受控 <textarea class="message-input-textarea">，inputType='textarea'（fill 可写入）
 *   - 发送：点击 div.message-input-right-button-send（已验证可发出消息）
 *   - copy：回复区复制按钮是 div[aria-label="复制"]，但用户消息也有同款按钮，
 *           必须用父级 .response-message-footer 限定，否则会误点用户气泡的复制
 *   - container：真实回复正文在 .qwen-chat-message-assistant 内的 .custom-qwen-markdown
 *                （之前 P(-1) 猜的 .response-message-content 在真实 DOM 中不存在）
 *   - stop：留空 → 回复生成快（~2s），侦察全程未捕获停止按钮；完成判定走信号 B（容器静默）
 */
const CONFIG: ProviderConfig = {
  name: 'qwen',
  homeUrl: 'https://chat.qwen.ai',
  newChatUrl: 'https://chat.qwen.ai',
  // 真实 DOM（2026-07-31 侦察确认）：输入框是受控 <textarea class="message-input-textarea">
  inputSelector: 'textarea.message-input-textarea',
  inputType: 'textarea',
  // 候选输入框：真实页面可能是 plaintext-only 或 textarea，逐个兜底命中
  inputSelectorCandidates: [
    'textarea.message-input-textarea',
    'textarea',
    'div[contenteditable="plaintext-only"]',
    '[contenteditable="plaintext-only"]',
  ],
  // 发送按钮（侦察确认）：填完文本后点击它，比依赖 Enter 稳
  sendButtonSelector: 'div.message-input-right-button-send',
  // 水合窗口：qwen 是 React + AntD，输入框入 DOM 后还要一会儿才挂上 onChange。
  // 过短会出现「DOM value 有文本但组件 state 为空 → 点发送发出空消息」。
  readyDelayMs: 2000,
  // 信号 A：留空（侦察全程未捕获停止按钮，回复生成太快）→ 自动退化为信号 B
  stopButtonSelector: '',
  // 复制按钮（侦察确认）：父级 .response-message-footer 限定，排除用户消息上的同款"复制"按钮
  copyButtonSelector: '.response-message-footer [aria-label="复制"]',
  // 回复容器（侦察确认）：assistant 消息的 markdown 正文块；信号 B 监控 + DOM fallback 提取都用它
  responseContainerSelector: '.qwen-chat-message-assistant .custom-qwen-markdown',
  loginUrl: 'https://chat.qwen.ai',
  protocol: QWEN_PROTOCOL,
  // Step 4 阶段1：qwen 短/长 prompt 均验证完整（mid+long 双验证，相似度 1.0/91.6%），显式覆盖翻 primary。
  captureMode: 'primary',
};

export class QwenAdapter extends BaseWebChatAdapter {
  readonly name = CONFIG.name;
  readonly config = CONFIG;
}
