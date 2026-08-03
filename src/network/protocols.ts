/**
 * 五 Provider 协议配置（Step 0 侦察结论，提案 §5）。
 *
 * 这是网络层监听方案的「数据」层：差异全部用 ProtocolConfig 字段表达，新增 Provider = 加一份 config。
 * 先不接入具体 adapter（Step 2 才把 captureResponse 接到这里）。
 *
 * 字段来源（提案 §5 Step 0 实测表）：
 *   - qwen      http-sse   endMarker="status":"finished"   chunkMode=delta  phase:thinking_summary 需过滤
 *   - deepseek  http-sse   endMarker=event: close         chunkMode=delta(自定义 {v:...} APPEND)
 *   - claude    http-sse   endMarker=message_stop         chunkMode=delta  delta.type=thinking_delta 需过滤
 *   - chatgpt   http-sse   endMarker=[DONE]               chunkMode=delta(自定义 v.message.content.parts)
 *   - gemini    http-json  endMarker=无(靠连接关闭)        chunkMode=cumulative ⚠️ googleChunk 私有分块
 *
 * ⚠️ claude / chatgpt 的 contentFieldPath 与 chunkMode 来自旧裸 CDP 侦察（结构可靠），
 *    但须 Step 2 在有显示环境用新链路（response.text()）复验解码与 pathname。
 */

import { ProtocolConfig } from './types.js';

/**
 * gemini 专用提取：遍历二次序列化后的内层结构，定位 `rc_*` 条目正文。
 * 内层为数组 `[null, [convIds], null, null, [rcList], ...]`；
 * 每个 rc 条目形如 `["rc_<id>", ["<正文>"], ...]`，取 `rc[1][0]`。
 * cumulative 下每块是全量文本，取最长即最终答案（天然排除尾部较短的会话标题干扰块）。
 */
function geminiContentExtractor(inner: any): string | null {
  let best = '';
  const walk = (node: any): void => {
    if (node == null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      if (typeof node[0] === 'string' && node[0].startsWith('rc_') && Array.isArray(node[1])) {
        const t = node[1][0];
        if (typeof t === 'string' && t.length > best.length) best = t;
      }
      for (const c of node) walk(c);
    } else {
      for (const k of Object.keys(node)) walk((node as Record<string, unknown>)[k]);
    }
  };
  walk(inner);
  return best || null;
}

export const QWEN_PROTOCOL: ProtocolConfig = {
  type: 'http-sse',
  host: 'chat.qwen.ai',
  pathnamePattern: /^\/api\/v2\/chat\/completions/,
  endMarker: /"status"\s*:\s*"finished"/i,
  contentFieldPath: 'choices[0].delta.content',
  chunkMode: 'delta',
  contentGuard: {
    phaseField: 'choices[0].delta.phase',
    phaseAccept: ['answer'],
  },
  requestBodyHasPrompt: true,
  encrypted: false,
};

export const DEEPSEEK_PROTOCOL: ProtocolConfig = {
  type: 'http-sse',
  host: 'chat.deepseek.com',
  pathnamePattern: /^\/api\/v0\/chat\/completion/,
  endMarker: /^event:\s*close/m,
  contentFieldPath: 'v',
  chunkMode: 'delta',
  requestBodyHasPrompt: true,
  encrypted: false,
};

export const CLAUDE_PROTOCOL: ProtocolConfig = {
  type: 'http-sse',
  host: 'claude.ai',
  pathnamePattern: /^\/api\/organizations\/[^/]+\/chat_conversations\/[^/]+\/completion/,
  endMarker: /message_stop/,
  contentFieldPath: 'delta.text',
  chunkMode: 'delta',
  contentGuard: {
    phaseField: 'delta.type',
    phaseAccept: ['text_delta'],
  },
  requestBodyHasPrompt: true,
  encrypted: false,
};

export const CHATGPT_PROTOCOL: ProtocolConfig = {
  type: 'http-sse',
  host: 'chatgpt.com',
  pathnamePattern: /^\/backend-api\/f\/conversation/,
  endMarker: '[DONE]',
  contentFieldPath: 'v.message.content.parts',
  chunkMode: 'delta',
  requestBodyHasPrompt: true,
  encrypted: false,
};

export const GEMINI_PROTOCOL: ProtocolConfig = {
  type: 'http-json',
  host: 'gemini.google.com',
  pathnamePattern: /^\/_\/BardChatUi\/data\/[^/]+\/StreamGenerate$/,
  // 无显式结束标记 → 靠连接关闭判定（response.text() resolve 即完整）
  contentExtractor: geminiContentExtractor,
  chunkMode: 'cumulative',
  googleChunk: true,
  requestBodyHasPrompt: false,
  encrypted: false,
};

export const PROTOCOLS: Record<string, ProtocolConfig> = {
  qwen: QWEN_PROTOCOL,
  deepseek: DEEPSEEK_PROTOCOL,
  claude: CLAUDE_PROTOCOL,
  chatgpt: CHATGPT_PROTOCOL,
  gemini: GEMINI_PROTOCOL,
};
