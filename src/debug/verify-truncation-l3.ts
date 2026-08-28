/**
 * L3 截断透传单元验证（Claude 评审要求，替代"代码审查兜底"的空话）。
 *
 * 目标：人为构造「netHit=true（网络匹配到流端点、matchedCount>0）但响应被硬上限截断」
 *   → ResponseListener 返回 complete=false 且 text 非空 → primary 分支 truncated=true 的真实路径。
 * 不依赖浏览器：用 mock Playwright context / response 驱动 ResponseListener。
 *
 * 为什么分两个进程：RESPONSE_HARD_CAP_MS 是 hardCap.ts 加载时的模块级常量，进程内不可变，
 * 故 l3（硬上限 500ms）与 l1（硬上限 120000ms）必须分别启动进程，在 hardCap.ts 加载前设好 env。
 *
 * 运行：
 *   tsx src/debug/verify-truncation-l3.ts l3   # 硬上限 500ms < 5s 静默窗 → 硬上限先触发 → complete=false
 *   tsx src/debug/verify-truncation-l3.ts l1   # 硬上限 120000ms 且发送 endMarker → complete=true
 *
 * 验证点（对应 docs/groupA-test-matrix.md §3 的 L3 一行）：
 *   - l3：matchedResponses>0（网络命中）+ complete=false（被硬上限截断）+ text 非空（netHit 成立）
 *         + truncated（镜像 BaseWebChatAdapter.ts:571 的 `net.result?.complete === false`）=== true
 *   - l1：endMarker 命中 → complete=true + truncated === false
 *
 * captureAnswer 三分支（shadow 恒 false @557 / primary @571 / network-fallback 恒 false @585）
 * 是同一 `complete` 值的单行三元，由代码审查覆盖；本 harness 验证的是真正不确定、且浏览器无关的
 * ResponseListener 硬上限截断机制本身。
 */
const scenario = process.argv[2] ?? 'l3';
// ⚠️ 必须在 hardCap.ts / ResponseListener.ts 加载【之前】设置，
// 否则 RESPONSE_HARD_CAP_MS 模块常量已在模块求值时定死。
process.env.AIRUNTIME_HARD_CAP_MS = scenario === 'l1' ? '120000' : '500';

import type { ProtocolConfig } from '../network/types.js';

const { ResponseListener } = await import('../network/ResponseListener.js');
const { resolveHardCapMs } = await import('../config/hardCap.js');

// ---------- mock Playwright（最小可用，仅满足 ResponseListener 的 on('response') 契约）----------
function makeMockContext() {
  const handlers: Record<string, Array<(arg: unknown) => void>> = {};
  return {
    on(event: string, cb: (arg: unknown) => void) {
      (handlers[event] ??= []).push(cb);
    },
    off(event: string, cb: (arg: unknown) => void) {
      handlers[event] = (handlers[event] ?? []).filter((h) => h !== cb);
    },
    emit(event: string, arg: unknown) {
      (handlers[event] ?? []).forEach((h) => h(arg));
    },
  };
}
function makeMockResponse(urlStr: string, bodyBuf: Buffer) {
  return {
    url: () => urlStr,
    request: () => ({ method: () => 'POST' }),
    body: async () => bodyBuf,
  };
}

const cfg: ProtocolConfig = {
  type: 'http-sse',
  host: 'api.test.com',
  pathnamePattern: /^\/chat\//,
  endMarker: '[DONE]',
  chunkMode: 'delta',
  contentFieldPath: 'choices[0].delta.content',
};

function buildBody(s: string): Buffer {
  if (s === 'l1') {
    // 正常收尾：首块带正文 + 末块携带 endMarker
    return Buffer.from(
      'data: {"choices":[{"delta":{"content":"hello world"}}]}\n\n' + 'data: [DONE]\n\n',
      'utf8',
    );
  }
  // l3：匹配到流端点但无 endMarker（响应仍在进行中）→ 硬上限先于静默窗触发
  return Buffer.from('data: {"choices":[{"delta":{"content":"hello world"}}]}\n\n', 'utf8');
}

async function main() {
  // ctx 用 any 承载 mock 的 on/off/emit；仅 attach 时按 ResponseListener 契约 cast。
  const ctx: any = makeMockContext();
  const listener = new ResponseListener(cfg);
  listener.attach(ctx as unknown as import('playwright').BrowserContext);
  // 发射一个匹配的响应（POST 到 host+pathname，body 满足协议）
  ctx.emit('response', makeMockResponse('https://api.test.com/chat/abc', buildBody(scenario)));

  const result = await listener.waitForComplete(8000);
  const truncated = result.complete === false; // 镜像 BaseWebChatAdapter.ts:571 primary 分支
  const netHit = result.text.length > 0; // 网络匹配到且产出正文 → netHit 概念为 true

  console.log(
    `[verify-L3] scenario=${scenario} resolvedHardCapMs=${resolveHardCapMs()} ` +
      `complete=${result.complete} matched=${result.matchedResponses} textLen=${result.text.length} ` +
      `netHit=${netHit} truncated=${truncated}`,
  );

  let ok = true;
  if (scenario === 'l3') {
    if (!(result.matchedResponses > 0)) {
      console.error('FAIL l3: 网络未匹配 (matched=0)，netHit 不成立');
      ok = false;
    }
    if (result.complete !== false) {
      console.error('FAIL l3: complete 应为 false（被硬上限截断）');
      ok = false;
    }
    if (result.text.length === 0) {
      console.error('FAIL l3: text 为空（netHit 不成立）');
      ok = false;
    }
    if (truncated !== true) {
      console.error('FAIL l3: primary 分支 truncated 应为 true');
      ok = false;
    }
  } else {
    if (result.complete !== true) {
      console.error('FAIL l1: complete 应为 true（endMarker 正常收尾）');
      ok = false;
    }
    if (truncated !== false) {
      console.error('FAIL l1: 正常收尾 truncated 应为 false');
      ok = false;
    }
  }

  if (ok) {
    console.log(`[verify-L3] PASS scenario=${scenario}`);
    process.exit(0);
  } else {
    console.error(`[verify-L3] FAIL scenario=${scenario}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('[verify-L3] ERROR', e);
  process.exit(2);
});
