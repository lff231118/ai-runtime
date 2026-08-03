/**
 * 引擎逻辑 Mock 验证（不依赖任何真实账号 / 网络）。
 * 用一个本地 HTML 模拟 AI 聊天页面，跑真实的 BaseWebChatAdapter 全流程：
 *   模拟粘贴发送 → 信号 A（停止按钮消失）→ 信号 B（容器 DOM 稳定）→ 复制按钮 / DOM 提取
 * 同时对所有已注册适配器做「copy 选择器非空」sanity 检查（防止空 copy 静默返回空回归）。
 *
 * 运行：npx tsx test/mock-verify.ts  （需先 npx playwright install chromium）
 */
import { chromium } from 'playwright';
import * as path from 'path';
import * as url from 'url';
import { fileURLToPath } from 'url';
import { BaseWebChatAdapter } from '../src/providers/BaseWebChatAdapter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import type { ProviderConfig } from '../src/providers/base.js';
import { ChatGptAdapter } from '../src/providers/chatgpt.js';
import { ClaudeAdapter } from '../src/providers/claude.js';
import { GeminiAdapter } from '../src/providers/gemini.js';
import { QwenAdapter } from '../src/providers/qwen.js';
import { DeepSeekAdapter } from '../src/providers/deepseek.js';

class MockAdapter extends BaseWebChatAdapter {
  readonly name = 'mock';
  readonly config: ProviderConfig = {
    name: 'mock',
    homeUrl: url.pathToFileURL(path.join(__dirname, 'mock-chat.html')).href,
    newChatUrl: url.pathToFileURL(path.join(__dirname, 'mock-chat.html')).href,
    inputSelector: '#prompt-input',
    inputType: 'contenteditable',
    stopButtonSelector: '#stop-btn',
    copyButtonSelector: '.copy-btn',
    responseContainerSelector: '.response',
    loginUrl: 'about:blank',
  };
}

async function main(): Promise<void> {
  const browser = await chromium.launch();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  const adapter = new MockAdapter();
  await adapter.openNewChat(page);
  console.log('[1] 已加载 mock 页面');

  await adapter.sendPrompt(page, '测试消息（模拟粘贴 + Enter 发送）');
  console.log('[2] 已模拟粘贴并触发发送');

  await adapter.waitForResponse(page);
  console.log('[3] 信号 A/B 判定回复完成');

  const md = await adapter.extractResponse(page);
  console.log('[4] 提取到的 Markdown:\n----\n' + md + '\n----');

  if (!md.includes('模拟的 AI 回复内容')) {
    throw new Error('提取内容不正确：未包含预期回复文本');
  }
  console.log('[5] ✓ 提取内容校验通过');

  // 适配器注册 sanity：copy 选择器必须非空（否则 assertVerified 会拦截，但提前暴露更稳）
  const adapters = [
    new ChatGptAdapter(),
    new ClaudeAdapter(),
    new GeminiAdapter(),
    new QwenAdapter(),
    new DeepSeekAdapter(),
  ];
  for (const a of adapters) {
    if (!a.config.copyButtonSelector) {
      throw new Error(`适配器 ${a.name} 的 copyButtonSelector 为空，提取主路径不可用`);
    }
    console.log(`[sanity] ✓ ${a.name}: copy=${a.config.copyButtonSelector}`);
  }

  await browser.close();
  console.log('\n✅ 引擎 mock 验证全部通过（粘贴 / 信号A / 信号B / 提取 / 适配器注册）');
}

main().catch((e) => {
  console.error('\n❌ 验证失败:', e);
  process.exit(1);
});
