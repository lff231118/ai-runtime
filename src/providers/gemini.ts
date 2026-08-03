import { ProviderConfig } from './base.js';
import { BaseWebChatAdapter } from './BaseWebChatAdapter.js';
import { GEMINI_PROTOCOL } from '../network/protocols.js';

/**
 * Gemini 适配器。
 * 选择器于 2026-07-31 经真实 DOM 侦察 + 端到端实跑确认（src/debug/inspect.ts）：
 *   - input：`div.ql-editor[contenteditable="true"]`（Quill 编辑器）；发送用 Enter 即可，
 *     不配 sendButtonSelector（发送按钮 class 全是 Angular 动态后缀 ng-tns-cXXX，不稳定）。
 *   - stop：实测生成期间出现 `[aria-label="停止回答"]`（中文 UI）/ `[aria-label="Stop response"]`（英文 UI），
 *     用逗号选择器同时覆盖两种界面语言 → 信号 A 可用（比纯信号 B 更快更准）。
 *   - copy：**留空，故意的**。探针确认 Gemini 回复操作栏里只有「听回答」和
 *     `[data-test-id="more-menu-button"]`（显示更多选项），复制项藏在该按钮展开的二级菜单中，
 *     且菜单项文案随界面语言变化。为这点保真度去自动化一个本地化菜单不划算，
 *     直接走 DOM + turndown 兜底（实跑输出正确）。
 *     若日后需要更高保真（代码块/表格），可扩展 config 加 copyMenuTriggerSelector 两段式点击。
 *   - container：`.model-response-text`（实跑命中，DOM 兜底可正确提取正文）。
 */
const CONFIG: ProviderConfig = {
  name: 'gemini',
  homeUrl: 'https://gemini.google.com',
  newChatUrl: 'https://gemini.google.com',
  inputSelector: 'div[contenteditable="true"]',
  inputType: 'contenteditable',
  // Angular 首屏挂载较慢，给足水合窗口
  readyDelayMs: 2000,
  // 信号 A：实测存在，同时覆盖中/英文 UI
  stopButtonSelector: '[aria-label="停止回答"], [aria-label="Stop response"]',
  // 复制按钮：Gemini 无独立复制按钮（在二级菜单里）→ 留空，跳过剪贴板主路径
  copyButtonSelector: '',
  responseContainerSelector: '.model-response-text',
  loginUrl: 'https://accounts.google.com',
  protocol: GEMINI_PROTOCOL,
};

export class GeminiAdapter extends BaseWebChatAdapter {
  readonly name = CONFIG.name;
  readonly config = CONFIG;
}
