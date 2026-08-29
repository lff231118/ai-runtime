import { ProviderConfig } from './base.js';
import { BaseWebChatAdapter } from './BaseWebChatAdapter.js';
import { QIANWEN_PROTOCOL } from '../network/protocols.js';

/**
 * 千问国内版（www.qianwen.com）适配器。
 *
 * ⚠️ 命名区分：本项目已有 qwen.ts 指向国际版 chat.qwen.ai（QWEN_PROTOCOL，endMarker=finished）。
 *   本文件是国内版 www.qianwen.com（chat2.qianwen.com），是完全不同的站点 + 协议，
 *   provider name 用 `qianwen` 与 `qwen` 并存，不冲突。
 *
 * 选择器依据（2026-08-27 真实登录 + 长文回复实测，capture-qianwen-sse / capture-qianwen-long）：
 *   - input：输入外壳 [data-chat-input-shell="true"]，内部是 Slate 编辑器 contenteditable。
 *            探针用「外壳 + contenteditable + textarea」首个命中 + keyboard.type 成功发送。
 *   - send：实测 [aria-label="发送消息"] 点击成功（probe 日志 clicked button aria=发送消息）。
 *   - stop：长文生成中未专门抓取，留空 → 走信号 B（容器 DOM 静默判完成）。
 *   - copy：⚠️ 未 hover 到复制按钮（千问复制项疑似 hover 才渲染，静态分析候选
 *           .qk-md-copy-icon / [data-icon-type="qwpcicon-copy"] 未实测验证）→ 暂留空。
 *           有 responseContainerSelector 即可走 DOM + turndown 兜底，属可用状态（同 gemini 先例）。
 *   - container：实测回复正文在 .qk-markdown.qk-markdown-complete（稳定类名，无 hash），
 *                层级 .markdown-pc-special-class → .qk-markdown.qk-markdown-react.qk-markdown-complete
 *                → .qk-md-paragraph → span.qk-md-text.complete。
 */
const CONFIG: ProviderConfig = {
  name: 'qianwen',
  homeUrl: 'https://www.qianwen.com/',
  newChatUrl: 'https://www.qianwen.com/',
  inputSelector: '[data-chat-input-shell="true"] [contenteditable="true"]',
  inputType: 'contenteditable',
  inputSelectorCandidates: [
    '[data-chat-input-shell="true"] [contenteditable="true"]',
    '[data-slate-editor="true"]',
    '[contenteditable="true"]',
    'textarea',
  ],
  // 实测发送按钮：aria-label 为「发送消息」
  sendButtonSelector: '[aria-label="发送消息"]',
  // React + Slate 水合窗口：输入框入 DOM 后还需等待 onChange 挂载，否则发出空消息
  readyDelayMs: 2000,
  // 信号 A：留空（复制按钮 hover 复扫时一并抓停止按钮再回填）→ 自动退化为信号 B
  stopButtonSelector: '',
  // 复制按钮：未 hover 到，暂空（待 inspect 复扫）；有容器可走 DOM+turndown 兜底
  copyButtonSelector: '',
  // 回复容器（实测确认）：assistant 回复的 markdown 正文块
  responseContainerSelector: '.qk-markdown.qk-markdown-complete',
  loginUrl: 'https://www.qianwen.com/',
  protocol: QIANWEN_PROTOCOL,
  // 网络层 SSE 干净（fetch 拦截零乱码），但真机双轨多样本（4+）复测发现 net 文本不完整：
  // ① 图片 URL 被吞（长回复 net 丢 ~284 字符的 OSS 图片链接，sel 有 net 无）——功能性内容丢失；
  // ② 分隔符渲染差异（net `---` vs sel `* * *`）、卡片占位符差异（功能性弱，可忽略）。
  // → 维持 shadow，用干净 sel 作权威输出；待 extractor 补抓图片 URL 后再评估翻 primary
  //   （逆转了 2026-08-29 一度翻 primary 的决定：当时仅凭单条短样本 100% 下判，多样本证伪）。
  captureMode: 'shadow',
};

export class QianwenAdapter extends BaseWebChatAdapter {
  readonly name = CONFIG.name;
  readonly config = CONFIG;
}
