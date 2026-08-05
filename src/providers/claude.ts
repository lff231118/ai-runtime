import { ProviderConfig } from './base.js';
import { BaseWebChatAdapter } from './BaseWebChatAdapter.js';
import { CLAUDE_PROTOCOL } from '../network/protocols.js';

/**
 * Claude 适配器。
 * 选择器于 2026-07-31 由 src/debug/inspect.ts 实跑侦察得到（claude.json 登录态已保存）：
 *   - 输入框：div[contenteditable="true"]（tiptap ProseMirror，contenteditable 写入）
 *   - 发送：无独立发送按钮，走 Enter（sendButtonSelector 留空）
 *   - 复制：button[data-testid="action-bar-copy"]（aria=Copy，每条 AI 回复一行，.last() 取最后一条）
 *   - 回复容器：div.group.group/message-row（"Claude responded: ..." 承载 AI 回复，.last() 取最后一条）
 *   - 停止：侦察时扫描不到可见停止按钮（发送太快已完成），保留 [aria-label="Stop response"] 作信号 A，
 *           运行时若缺失自动降级到信号 B（容器 DOM 静止）。
 * 注：早期 [role="article"] 已失效（当前 DOM 改为 message-row），误用会导致 waitForResponse 45s 超时。
 */
const CONFIG: ProviderConfig = {
  name: 'claude',
  homeUrl: 'https://claude.ai',
  newChatUrl: 'https://claude.ai/new',
  inputSelector: 'div[contenteditable="true"]',
  inputType: 'contenteditable',
  inputSelectorCandidates: ['div[contenteditable="plaintext-only"]', '[contenteditable="true"]'],
  // 信号 A：停止生成按钮（侦察时多为已完成态未捕获，缺失则降级信号 B）
  stopButtonSelector: '[aria-label="Stop response"]',
  // 复制按钮 + 剪贴板主路径（稳定，aria=Copy）
  copyButtonSelector: '[data-testid="action-bar-copy"]',
  // 回复容器（信号 B 监听对象 + DOM 兜底提取对象）。
  // 注意 Tailwind 命名组 class 含 `/`（group/message-row），Playwright CSS 引擎必须转义为 `\`，
  // 故字符串写作 `\\/`，否则 waitForSelector 永远匹配不到、45s 超时。
  // 已用 headed 实测：count=2、.last() 文本="Claude responded: 北京是..."（即最后一条 AI 回复）。
  responseContainerSelector: 'div.group.group\\/message-row',
  // 水合等待窗口，避免 React 未挂监听时写入空消息
  readyDelayMs: 2000,
  loginUrl: 'https://claude.ai/login',
  protocol: CLAUDE_PROTOCOL,
  // Step 4 翻 primary（网络文本权威）：claude 的 text/event-stream 缺 charset → CDP 默认按 Latin-1 解，
  // 干净 UTF-8 字节被双重编码。修复见 src/network/encoding.ts 的 decodeBodyBuffer（CP1252 反向还原），
  // 2026-08-05 已用 4 个新提示词（2 短 2 长）真机复测验证 netText 全净、跨 chunk 无回归。
  // 已知局限（非阻塞，留痕）：decodeBodyBuffer 属 B 类模式匹配式反向还原，安全阀门为「含 CJK」；
  // 若 claude 某次纯非中文回复（纯日语假名/韩语/带重音欧洲语言）同样触发 CDP charset 误判，
  // 会因「含 CJK」阀过不了而静默放过一次乱码——与 chatgpt 机器键守卫白名单局限同类。
  captureMode: 'primary',
};

export class ClaudeAdapter extends BaseWebChatAdapter {
  readonly name = CONFIG.name;
  readonly config = CONFIG;
}
