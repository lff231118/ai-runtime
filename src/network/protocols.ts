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
 *   - chatgpt   http-sse   endMarker=[DONE]               chunkMode=delta(JSON-patch 流式，contentExtractor 专用)
 *   - gemini    http-json  endMarker=无(靠连接关闭)        chunkMode=cumulative ⚠️ googleChunk 私有分块
 *
 * ⚠️ chatgpt 旧配置 contentFieldPath='v.message.content.parts' 来自旧裸 CDP 侦察；真机抓包
 *    （capture-chatgpt-raw.ts）实证其结构为 JSON-patch 流式（v 为字符串片段或 patch 数组），
 *    v.message.content.parts 实际仅在空骨架块出现 → 改为 contentExtractor 专用提取（见下）。
 *    claude 的 contentFieldPath 已据真机复验正确。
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

/**
 * deepseek 专属提取：
 *  - 朴素 contentFieldPath='v' 会把流末尾的终止哨兵块 `{"v":"FINISHED"}` 一并拼进正文；
 *    primary 模式下 netText 即生产输出，必须滤掉该哨兵，否则用户会看到答案末尾挂着 "FINISHED"。
 *  - **首字丢失根因**：deepseek 流首块是 object-v 帧
 *    `{"v":{"response":{"fragments":[{content:"<种子正文>"}]}}}`，其 `v` 为对象（非字符串），
 *    朴素逻辑把这类帧当成「非内容」丢弃 → 首块正文（如「秋天」）丢失，表现为「首字没、其余全在」。
 *    故 object-v 帧需额外抽取 `response.fragments[].content` 作为种子正文。
 *  - **位置守卫（结构性防护，Claude 建议）**：object-v 帧的种子抽取只允许在「尚未输出任何 string-v 增量」
 *    时发生（即流刚开始、还在读种子帧阶段）；一旦已经输出过 string-v 增量，后续任何 object-v 帧一律丢弃，
 *    不再看它是否含 fragments。这样即使将来出现周期性快照式 object-v 帧，也会被位置限制挡住，
 *    不依赖「当前样本只有 1 个 object-v 帧」的运气，避免重复计数。
 *    parseSSE 同步执行、单线程，无并发问题；每次 parseProtocol 入口 reset（见 resetDeepseekSeedState）。
 */
// deepseek 流位置守卫状态：是否已输出过 string-v 增量。
let _dsStringVSeen = false;

/** parseProtocol 入口调用，重置位置守卫状态 */
export function resetDeepseekSeedState(): void {
  _dsStringVSeen = false;
}

export function deepseekContentExtractor(chunk: any): string | null {
  const v = chunk?.v;
  if (typeof v === 'string') {
    if (v === 'FINISHED') return null; // 终止哨兵，丢弃
    _dsStringVSeen = true; // 进入增量阶段（位置守卫失效）
    return v;
  }
  // object-v 帧（含 fragments 首块）：仅在尚未输出任何 string-v 增量时抽取（种子阶段）
  if (v && typeof v === 'object') {
    if (_dsStringVSeen) return null; // 位置守卫：增量阶段后的 object-v 帧一律丢弃，防快照重复
    const frags = (v as any).response?.fragments;
    if (Array.isArray(frags)) {
      return frags.map((f: any) => (typeof f?.content === 'string' ? f.content : '')).join('');
    }
    return null;
  }
  return null;
}

export const DEEPSEEK_PROTOCOL: ProtocolConfig = {
  type: 'http-sse',
  host: 'chat.deepseek.com',
  pathnamePattern: /^\/api\/v0\/chat\/completion/,
  endMarker: /^event:\s*close/m,
  contentFieldPath: 'v',
  contentExtractor: deepseekContentExtractor,
  // 位置守卫状态需在每次解析入口重置（同步、单线程，parseProtocol 内部调用）
  resetExtractor: resetDeepseekSeedState,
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

/**
 * chatgpt 专用提取：其 /backend-api/f/conversation 是 JSON-patch 流式协议，
 * 与「contentFieldPath 指向固定嵌套字段」的常规 delta 协议不同，不能用 getByPath。
 *
 * 真实结构（capture-chatgpt-raw.ts 抓包实证，data/protocol-probe/chatgpt-raw-dump.txt）：
 *   - 文本片段以两种形态出现：
 *     1) {"p":"/message/content/parts/0","o":"append","v":"<文本>"} —— 显式 patch op
 *     2) {"v":"<文本>"} —— 续传块（p 继承上一次 append 目标，v 为纯字符串）
 *   - 骨架 / 状态块则是 {"v":{message:{...}}}（v 为对象）或 patch 数组里混有 status 等替换 op。
 *
 * 规则：chunk.v 为字符串 → 即文本片段；chunk.v 为 patch 数组 → 仅取 o==="append" 且 v 为字符串的 op；
 *      其余（v 为对象或缺失）→ null，避免把消息骨架 / 用户 input_message / 状态替换串进答案。
 */
function chatgptContentExtractor(chunk: any): string | null {
  const v = chunk?.v;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    let s = '';
    for (const op of v) {
      if (op && op.o === 'append' && typeof op.v === 'string') s += op.v;
    }
    return s || null;
  }
  return null;
}

export const CHATGPT_PROTOCOL: ProtocolConfig = {
  type: 'http-sse',
  host: 'chatgpt.com',
  // ⚠️ 必须排除 /prepare、/init 等子路径：ResponseListener 取「时间窗内第一个匹配」的响应体，
  // 而 chatgpt 发消息时先打 /conversation/prepare（POST）再打 /conversation（真实流），
  // 宽松正则 /^\/backend-api\/f\/conversation/ 会同时匹配两者，导致误抓体积很小的预检响应
  // （无 v 文本 → netStatus miss），真实流被「只取首个匹配」逻辑丢弃。精确匹配主端点，排除所有子路径。
  pathnamePattern: /^\/backend-api\/f\/conversation(\?.*)?$/,
  endMarker: '[DONE]',
  contentExtractor: chatgptContentExtractor,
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
