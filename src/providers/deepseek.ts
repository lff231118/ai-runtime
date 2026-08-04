import { ProviderConfig } from './base.js';
import { BaseWebChatAdapter } from './BaseWebChatAdapter.js';
import { DEEPSEEK_PROTOCOL } from '../network/protocols.js';

/**
 * DeepSeek 适配器。
 * 选择器来自 2026-07-31 真实 DOM 探针实跑确认（src/debug/probe-deepseek.ts）：
 *   - input：<textarea placeholder="给 DeepSeek 发送消息">，全页仅此一个可见 textarea。
 *            注意不是 contenteditable —— 通用 inspect 的关键词扫描对 DeepSeek 会误判。
 *   - send：无需按钮，Enter 即可发送（探针验证：回车后 value 被清空、消息进会话区）。
 *           发送按钮本身是 div.ds-button--primary（图标 path 前缀 M8.3125 0.981587），备用。
 *   - stop：全程未出现（回复过快），留空 → 走信号 B（容器 DOM 静默判完成）。
 *   - copy：操作栏是纯 SVG 图标，无 aria-label 也无含 copy 的 class，只能靠图标 path 数据定位。
 *           且操作栏位于 .ds-message 之外，与回复容器是兄弟关系，无法用父级限定；
 *           页面上会出现 2 个同款按钮（用户消息 + 助手消息），靠 ResponseExtractor 取 .last() 命中助手侧。
 *   - container：.ds-markdown.ds-assistant-message-main-content（探针确认仅匹配助手回复，用户消息不命中）。
 */
const CONFIG: ProviderConfig = {
  name: 'deepseek',
  homeUrl: 'https://chat.deepseek.com',
  newChatUrl: 'https://chat.deepseek.com',
  inputSelector: 'textarea',
  inputType: 'textarea',
  inputSelectorCandidates: ['textarea', 'div[contenteditable="true"]'],
  // React 水合窗口：DOM 里有 textarea ≠ 已挂上 onChange，需等待后再写入
  readyDelayMs: 2000,
  // 信号 A：回复过快，探针全程未捕获停止按钮 → 留空，仅靠信号 B
  stopButtonSelector: '',
  copyButtonSelector: 'div[role="button"]:has(path[d^="M6.14929 4.02032"])',
  responseContainerSelector: '.ds-markdown.ds-assistant-message-main-content',
  loginUrl: 'https://chat.deepseek.com',
  protocol: DEEPSEEK_PROTOCOL,
  // Step 4 阶段1：deepseek 网络层已验证可翻 primary（信号C happy path，selText 34→249、similar度 1.4%→92%~100%），显式覆盖。
  captureMode: 'primary',
};

export class DeepSeekAdapter extends BaseWebChatAdapter {
  readonly name = CONFIG.name;
  readonly config = CONFIG;
}
