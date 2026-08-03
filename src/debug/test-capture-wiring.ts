/**
 * Step 2 接线验证：用 mock 的 Playwright context/page 跑完整的
 *   beginNetworkCapture(ctx) → 发响应 → captureAnswer(page, ctx)
 * 管线，验证：
 *   1) chatgpt SSE（primary）：网络 delta 拼接正确、source=network
 *   2) gemini Google 私有分块（primary）：取到全量正文、cumulative 不重复
 *   3) shadow 模式：选择器为权威、记录相似度(>0.99)、netText 落盘
 *   4) 网络无匹配（超时）：回退选择器、记录 netError
 *   5) off 模式：等价于选择器、无 netText
 *
 * 不启真实浏览器：ResponseListener 只依赖 context.on('response') + response.text()，
 * 用 FakeContext / fakeResponse 即可完整驱动。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import { BaseWebChatAdapter } from '../providers/BaseWebChatAdapter.js';
import { CHATGPT_PROTOCOL, GEMINI_PROTOCOL } from '../network/protocols.js';
import type { ProviderConfig } from '../providers/base.js';

// ---------- mock 基础设施 ----------

class FakeContext {
  private handlers: Array<(r: unknown) => void> = [];
  on(ev: string, cb: (r: unknown) => void): void {
    if (ev === 'response') this.handlers.push(cb);
  }
  off(ev: string, cb: (r: unknown) => void): void {
    if (ev === 'response') this.handlers = this.handlers.filter((h) => h !== cb);
  }
  emit(r: unknown): void {
    for (const h of [...this.handlers]) h(r);
  }
  /** 已挂载的 response 监听数量（验证不泄漏用） */
  count(): number {
    return this.handlers.length;
  }
}

function fakeResponse(url: string, method: string, body: string) {
  return {
    url: () => url,
    request: () => ({ method: () => method }),
    text: () => Promise.resolve(body),
  };
}

// ---------- 测试用适配器（覆盖 extractResponse 避免真实 DOM） ----------

class TestAdapter extends BaseWebChatAdapter {
  readonly name = 'test';
  readonly config: ProviderConfig;
  cannedSelector = '北京是中华人民共和国的首都。';
  constructor(cfg: ProviderConfig) {
    super();
    this.config = cfg;
  }
  async extractResponse(_page: Page): Promise<string> {
    return this.cannedSelector;
  }
}

// ---------- 断言 ----------

let passed = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error('  ✗ FAIL: ' + msg);
  passed++;
  console.log('  ✓ ' + msg);
}

// ---------- 数据 ----------

const CHATGPT_SSE =
  'data: {"v":{"message":{"content":{"parts":["北京是"]}}}}\n\n' +
  'data: {"v":{"message":{"content":{"parts":["中华人民共和国"]}}}}\n\n' +
  'data: {"v":{"message":{"content":{"parts":["的首都，一座兼具古典与现代的城市。"]}}}}\n\n' +
  'data: [DONE]\n\n';
const CHATGPT_ANSWER = '北京是中华人民共和国的首都，一座兼具古典与现代的城市。';

const chatgptCfg: ProviderConfig = {
  name: 'chatgpt',
  homeUrl: 'https://chatgpt.com',
  newChatUrl: 'https://chatgpt.com',
  inputSelector: 'div',
  inputType: 'contenteditable',
  responseContainerSelector: 'div',
  protocol: CHATGPT_PROTOCOL,
};

const geminiCfg: ProviderConfig = {
  name: 'gemini',
  homeUrl: 'https://gemini.google.com',
  newChatUrl: 'https://gemini.google.com',
  inputSelector: 'div',
  inputType: 'contenteditable',
  responseContainerSelector: 'div',
  protocol: GEMINI_PROTOCOL,
};

const GEMINI_BODY = fs.readFileSync(
  path.resolve('data/protocol-probe/gemini-answer-raw-0.txt'),
  'utf8',
);
const GEMINI_URL = 'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate';

async function run(): Promise<void> {
  console.log('Step 2 接线验证 (src/debug/test-capture-wiring.ts)\n');

  // 1) primary + chatgpt SSE
  console.log('[1] primary 模式 / chatgpt SSE');
  process.env.NETWORK_CAPTURE = 'primary';
  {
    const ctx = new FakeContext();
    const adapter = new TestAdapter(chatgptCfg);
    adapter.beginNetworkCapture(ctx as unknown as BrowserContext);
    ctx.emit(fakeResponse('https://chatgpt.com/backend-api/f/conversation', 'POST', CHATGPT_SSE));
    const r = await adapter.captureAnswer({} as Page, ctx as unknown as BrowserContext, { netTimeoutMs: 2000 });
    assert(r.source === 'network', 'source = network');
    assert(r.text === CHATGPT_ANSWER, 'delta 拼接得到完整答案');
    assert(r.netText === r.text, 'netText 与 text 一致');
  }

  // 2) primary + gemini Google 分块（真实抓包）
  console.log('[2] primary 模式 / gemini Google 私有分块（真实报文）');
  process.env.NETWORK_CAPTURE = 'primary';
  {
    const ctx = new FakeContext();
    const adapter = new TestAdapter(geminiCfg);
    adapter.beginNetworkCapture(ctx as unknown as BrowserContext);
    ctx.emit(fakeResponse(GEMINI_URL, 'POST', GEMINI_BODY));
    const r = await adapter.captureAnswer({} as Page, ctx as unknown as BrowserContext, { netTimeoutMs: 2000 });
    assert(r.source === 'network', 'source = network');
    assert((r.text || '').includes('北京是'), '提取到正文（含「北京是」）');
    const dup = ((r.text || '').match(/北京是中华人民共和国的首都，是一座兼具/g) || []).length;
    assert(dup === 1, 'cumulative 不重复（全量仅出现一次，dup=' + dup + '）');
  }

  // 3) shadow 双轨
  console.log('[3] shadow 模式 / 双轨对照');
  process.env.NETWORK_CAPTURE = 'shadow';
  {
    const adapter = new TestAdapter(chatgptCfg);
    adapter.cannedSelector = CHATGPT_ANSWER; // 与网络一致 → 高相似度
    const ctx = new FakeContext();
    adapter.beginNetworkCapture(ctx as unknown as BrowserContext);
    ctx.emit(fakeResponse('https://chatgpt.com/backend-api/f/conversation', 'POST', CHATGPT_SSE));
    const r = await adapter.captureAnswer({} as Page, ctx as unknown as BrowserContext, { netTimeoutMs: 2000 });
    assert(r.source === 'selector', 'shadow: 选择器为权威');
    assert(r.text === adapter.cannedSelector, 'shadow: text 用选择器结果');
    assert(typeof r.similarity === 'number' && r.similarity! > 0.99, 'shadow: 相似度 > 0.99 (' + (r.similarity ?? 0).toFixed(3) + ')');
    assert(r.netText != null, 'shadow: 记录了 netText');
  }

  // 4) 网络无匹配 → 超时回退
  console.log('[4] primary 模式 / 网络无匹配（超时回退选择器）');
  process.env.NETWORK_CAPTURE = 'primary';
  {
    const adapter = new TestAdapter(chatgptCfg);
    adapter.cannedSelector = '选择器兜底内容';
    const ctx = new FakeContext();
    adapter.beginNetworkCapture(ctx as unknown as BrowserContext);
    // 不 emit 任何响应 → 超时
    const r = await adapter.captureAnswer({} as Page, ctx as unknown as BrowserContext, { netTimeoutMs: 300 });
    assert(r.source === 'network-fallback', 'source = network-fallback');
    assert(r.text === '选择器兜底内容', 'text 用选择器兜底');
    assert(!!r.netError, '记录了 netError（' + (r.netError || '').slice(0, 40) + '）');
  }

  // 5) off 模式
  console.log('[5] off 模式 / 等价于选择器');
  process.env.NETWORK_CAPTURE = 'off';
  {
    const adapter = new TestAdapter(chatgptCfg);
    adapter.cannedSelector = 'off 模式选择器结果';
    const ctx = new FakeContext();
    adapter.beginNetworkCapture(ctx as unknown as BrowserContext); // no-op
    ctx.emit(fakeResponse('https://chatgpt.com/backend-api/f/conversation', 'POST', CHATGPT_SSE)); // 无监听 → 忽略
    const r = await adapter.captureAnswer({} as Page, ctx as unknown as BrowserContext, { netTimeoutMs: 2000 });
    assert(r.source === 'selector', 'source = selector');
    assert(r.text === 'off 模式选择器结果', 'text 用选择器');
    assert(r.netText === undefined, '无 netText');
  }

  // 6) 异常路径：监听不泄漏（beginNetworkCapture 防御性清理 + disposeNetworkCapture）
  // 复现翠花 P1 场景：上一轮 execute 在 sendPrompt/waitForResponse 抛异常，captureAnswer 未执行，
  // 旧 listener 滞留（matched=false，下轮会重复匹配）。本轮 beginNetworkCapture 应清掉旧的。
  console.log('[6] 异常路径 / 监听不泄漏 + disposeNetworkCapture');
  process.env.NETWORK_CAPTURE = 'primary';
  {
    const ctx = new FakeContext();
    const adapter = new TestAdapter(chatgptCfg);
    adapter.beginNetworkCapture(ctx as unknown as BrowserContext);
    assert(ctx.count() === 1, 'beginNetworkCapture 后挂上 1 个监听');
    // 模拟「上轮异常未走 captureAnswer」：直接再次 beginNetworkCapture（防御性清理应生效）
    adapter.beginNetworkCapture(ctx as unknown as BrowserContext);
    assert(ctx.count() === 1, '重复 beginNetworkCapture 不累积（旧监听被清理，仍 1 个）');
    adapter.disposeNetworkCapture();
    assert(ctx.count() === 0, 'disposeNetworkCapture 后监听归零');
  }

  console.log(`\n全部通过：${passed} 项断言 ✓`);
}

run().catch((e) => {
  console.error(String(e));
  process.exit(1);
});
