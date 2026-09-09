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
 * chatgpt 专用提取（JSON-patch 流式，不能用 getByPath）：
 *   - 文本片段两种形态：
 *     1) {"p":"/message/content/parts/0","o":"append","v":"<文本>"} —— 显式 patch op
 *     2) {"v":"<文本>"} —— 续传块（p 继承上一次 append 目标）
 *   - 骨架 / 状态块：{"v":{message:{...}}}（v 为对象）或 patch 数组里混有 status 等替换 op。
 *
 * ⚠️ 图片生成等 tool 会在同一条 /backend-api/f/conversation 流里，向「非文本 part」
 *   （图片 / 多媒体 part，通常 parts/1+）append 元数据 JSON（含 "aspect_ratio" 等）。
 *   旧逻辑对所有字符串 v 照单全收 → 把图片 prompt 元数据混进正文
 *   （retest dump 的 16:9 blob：文件 A 在开头、文件 B 在句中「Pro /.../ Pro Max」）。
 *
 * 路径过滤（结构性判别）——**只拦截「显式指向非文本 part」的帧**：
 *   图片元数据帧实测有两种形态：① 显式 patch（带 p 指向 parts/1+）；② 无 p 的续传块
 *   （与首部文本续传块形态相同，无法靠 p 区分，retest-b3 实测 "aspect_ratio":"16:9" 由此混入
 *   netText 开头）。对 ② 在下方字符串分支用「机器键 aspect_ratio / prompt_image」内容判别兜底
 *   ——真实文本绝不含这些键，精准且不误伤。
 *   续传块（无 p）除机器键外一律保留——它们绝大多数是文本，且不必维护上下文状态，
 *   否则会把「首块前的续传文本」误吞（retest-b2 实测 netText 头部被截、长度仅 1233/4997 的回归）。
 */
/** 文本 part 判定：patch 路径精确指向 /message/content/parts/0 */
function isChatgptTextPart(p: string | undefined | null): boolean {
  if (!p) return false;
  return /\/message\/content\/parts\/0$/.test(p);
}

export function chatgptContentExtractor(chunk: any): string | null {
  const v = chunk?.v;
  const p: string | undefined = chunk?.p;

  // 仅拦截显式指向「非文本 part」的帧（图片 / 多媒体 / 元数据 JSON）。
  // 续传块（无 p）与显式文本 part 帧一律保留——这是最小且安全的判别：
  // 既剔除 blob（实测为显式非文本帧），又不丢失任何文本（含首块前的续传块）。
  if (p != null && !isChatgptTextPart(p)) return null;

  // 图片生成 tool 的元数据帧：实测为「无 p 续传块」形态（与首部文本续传块无法靠 p 区分），
  // 其 v 含机器键 aspect_ratio / prompt_image；真实文本绝不含这些键 → 精准拦截，
  // 避免 blob 混进正文（retest-b3 实测 "aspect_ratio":"16:9" 出现在 netText 开头）。
  //
  // ⚠️ 已知局限（结构性，非 bug）：这是「机器键白名单」而非「结构性路径过滤」——
  //   仅认 aspect_ratio / prompt_image 两个键名。若 chatgpt 未来换键名（或把图片元数据塞进
  //   其它字段），本守卫会**静默失效**：不报错，只会在某次真机测试 / 生产反馈里悄悄复现 b3 式
  //   blob 泄漏。这里**没有失败告警机制**——以后若出现 netText 头部/句中混入 JSON blob，
  //   排查时第一时间想到此处（战略上已决定不再深挖 patch 结构，接受此已知局限）。
  if (typeof v === 'string') {
    if (v.includes('aspect_ratio') || v.includes('prompt_image')) return null;
    return v;
  }

  if (Array.isArray(v)) {
    let s = '';
    for (const op of v) {
      const opP: string | undefined = op?.p;
      // 数组内 op 若显式指向非文本 part 则跳过，其余（文本 op / 续传 op）保留
      if (opP != null && !isChatgptTextPart(opP)) continue;
      if (op && op.o === 'append' && typeof op.v === 'string') {
        if (op.v.includes('aspect_ratio') || op.v.includes('prompt_image')) continue;
        s += op.v;
      }
    }
    return s || null;
  }

  return null;
}

/**
 * chatgpt 流内联注解 token 清洗：chatgpt 把引用(`cite`)/生成标记(`genui`)以私有区(PUA)字符
 * 包裹的内联 token 嵌进流文本，形如 `<U+E200>cite<U+E202>turn0news26<U+E201>`。
 * shadow 下 selText 把它们解析成干净 [1] 引用；primary 下若直接采用 netText 会裸奔成乱码。
 * 更糟的是 token 偶尔跨 chunk 边界被斩断——opener 落在被丢弃的结构化消息、仅 closer 残片
 * 黏进正文（如「进行news26<U+E201>优化」），造成断句损坏。
 *
 * 按字符层稳健清洗（不依赖 token 内部结构，天然抗跨 chunk 截断）：
 *   1) 删完整 token 跨度（<U+E200>…<U+E201>）
 *   2) 仅删 closer 前紧邻、且起点在「非 ASCII 边界」的「小写引用 id 残片」（如 news26 / turn0news26）；
 *      大写型号(NVDA)、英文词(iPhone)、纯数字(2026/17) 一律保留，杜绝误伤真实字母数字内容。
 *      ⚠️ 残余局限：紧贴中文后的纯小写真实词（如「型号abc」）仍可能被误判为残片删掉——
 *      真机复测须反向确认正文未被误吞（见 verify-chatgpt-cleanup 的 R 系列用例）。
 *   3) 扫清残余 PUA 注解字符（<U+E200>/<U+E202>/<U+E201> 任何落单）
 *   4) 压缩 token 占位留下的 >=3 连续空行
 * 注意：清洗会移除内联引用标记，primary 输出不再带 [1] 式引用（与 shadow 的 selText 相比
 * 少了引用链接）——这是「断句损坏 vs 丢引用」的取舍，引用丢失远优于裸乱码/断句。
 */
export function chatgptCleanup(text: string): string {
  return text
    // 1) 完整注解跨度：<U+E200> 到最近的 <U+E201>
    .replace(/\uE200[^\uE201]*\uE201/g, '')
    // 2) 跨 chunk 斩断遗留的「小写引用 id 残片」才删（如 news26 / turn0news26），
    //    且残片起点须在非 ASCII 边界（紧跟中文/标点/行首，确保不是英文词中间）：
    //      · 要求以小写字母开头 → 纯数字(日期 2026、型号尾 17) 不被吞
    //      · 限制全小写        → 大写型号/代码(NVDA、iPhone) 不被吞
    //      · 非 ASCII 边界守卫 → 空格分隔的英文词不被吞
    //    这是 Claude 复审点名的「误伤真实字母数字内容」风险防线；引用映射已另排期。
    .replace(/(?<![\x00-\x7F])[a-z][a-z0-9]{0,11}\uE201/g, '')
    // 2b) 已知 genui 标记残片 lTBE（可能带尾缀），同理仅非 ASCII 边界前删
    .replace(/(?<![\x00-\x7F])lTBE[a-z0-9]*\uE201/g, '')
    // 2c) 跨 chunk 斩断导致「无 closer」的引用 id 残片（如 0news22 / news22，
    //     源自 turn0newsNN 被撕裂、closer 丢失）——以小写 news+数字为特征，
    //     起点须在非 ASCII 边界（紧跟中文/标点/行首），避免吞掉英文词中的 news。
    .replace(/(?<![\x00-\x7F])(?:turn)?0?news\d+/g, '')
    // 3) 残余 PUA 注解字符（任何落单的 opener/separator/closer）
    .replace(/[\uE000-\uE2FF]/g, '')
    // 4) 压缩 >=3 连续换行为 2（token 占位留下的空行）
    .replace(/\n{3,}/g, '\n\n')
    .trim();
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
  // 提取后清洗内联注解 token（引用/生成标记），避免 primary 下裸奔乱码 + 跨 chunk 断句损坏
  postProcess: chatgptCleanup,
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

/* ============ 千问国内版 / 腾讯元宝（2026-08-27 实跑验证，2026-08-28 草案收紧） ============ */

/**
 * 千问国内版（www.qianwen.com / chat2.qianwen.com）正文提取：
 *   SSE 每帧 data:{ data:{ messages:[{mime_type, content, status}] } }。
 *   - 正文帧 mime_type='multi_load/iframe'，content 为全量累积文本（cumulative）；
 *   - 控制帧 signal/post、bar/progress、bar/iframe、survey/card 无 content（extractor 返回 null 天然跳过）。
 *   cumulative 模式下 parser 自动取最长（=最终答案）。
 */
function qianwenContentExtractor(chunk: any): string | null {
  const messages = chunk?.data?.messages;
  if (!Array.isArray(messages)) return null;
  for (const m of messages) {
    if (typeof m?.content === 'string' && m.content.length > 0) return m.content;
  }
  return null;
}

/**
 * Artifact 占位符注册表（可扩展）。
 * 每条正则匹配一类「网络文本里透出的非正文占位符 token」。
 * 新增类型只需 registerArtifactPattern() 追加，无需改 strip 核心逻辑。
 *
 * ⚠️ 铁律：注册表里的每一条正则【必须带 g 标志】。
 * 无 g 时 String.replace 只替换【第一处】匹配 —— 当同一响应里同类占位符出现 ≥2 次，
 * 第二个会被原样透出给调用方（正是本函数要防的污染）。这条回归曾经在生产代码里翻过车
 * （2026-08-30 重构丢失 g 标志），故 registerArtifactPattern 在注册时强制校验 g 标志，缺则直接抛错。
 *
 * 已知类型：
 *   - 千问国内版文档卡片：[(doc_common_card_N)]（Word/PDF 附件透出的卡片引用，非图片）
 *   - 腾讯元宝引用占位符：[ ](@replace=N)（结尾透出，归一后 net/sel 逐字符相等）
 *   - 千问视频卡片（2026-08-30 翠花实抓样本）：[(video_note_list_N)]
 *   - 元宝引用标注（2026-08-30 翠花实抓样本）：[ ](@mark_underline=N)
 */
const ARTIFACT_PATTERNS: RegExp[] = [
  /\[\(doc_common_card_\d+\)\]/g,
  /\[\]\(@replace=\d+\)/g,
];

/**
 * 注册新的 artifact 占位符正则（供外部 / 后续扩展用）。
 * @param pattern 必须带 `g` 标志（全局匹配）。缺 g 会导致只删首个匹配的严重回归，
 *                 故此处强制校验，缺 g 直接抛 TypeError（fail-fast，防后人重踩）。
 */
export function registerArtifactPattern(pattern: RegExp): void {
  if (!(pattern instanceof RegExp) || !pattern.global) {
    throw new TypeError(
      `[stripArtifactReferenceTokens] 注册的占位符正则必须带 g 标志（全局匹配），否则只删首个匹配导致占位符透出回归。收到: ${pattern}`,
    );
  }
  ARTIFACT_PATTERNS.push(pattern);
}

// 已确认样本（2026-08-30 翠花实机抓取），随模块加载一次性注册：
registerArtifactPattern(/\[\(video_note_list_\d+\)\]/g); // 千问视频卡片占位符
registerArtifactPattern(/\[\]\(@mark_underline=\d+\)/g); // 元宝引用标注占位符

/**
 * 统一剔除 artifact 占位符（postProcess 单一收口，对所有 type 统一生效）。
 * 遍历注册表逐条 replace（每条正则均带 g，全局删除）；仅删 token 本身，不做相邻换行替换 ——
 * 占位符独占的空白行由下游 `\n{3,}`→`\n\n` 归一，
 * 避免「inline 情形误插换行」；末尾 trim 与 chatgptCleanup 保持一致。
 */
export function stripArtifactReferenceTokens(text: string): string {
  if (!text) return text;
  let result = text;
  for (const pat of ARTIFACT_PATTERNS) {
    result = result.replace(pat, '');
  }
  return result
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const QIANWEN_PROTOCOL: ProtocolConfig = {
  type: 'http-sse',
  host: 'chat2.qianwen.com',
  // ⚠️ Risk② 收紧（2026-08-28）：原排查稿 /^\/api\/v2\/chat/ 未锚结尾，会误配
  //   /api/v2/chat-foo、/api/v2/chatbot 等兄弟端点。探针实测 pathname 精确为 /api/v2/chat
  //   （query 在 search 不进 pathname）→ 锚 $ 不影响匹配、零成本排除子路径。
  pathnamePattern: /^\/api\/v2\/chat$/,
  endMarker: /"status"\s*:\s*"complete"/,
  contentExtractor: qianwenContentExtractor,
  // 提取后剔除文档卡片占位符 [(doc_common_card_N)]（primary 下裸奔透出）
  postProcess: stripArtifactReferenceTokens,
  chunkMode: 'cumulative',
  requestBodyHasPrompt: true,
  encrypted: false,
};

/**
 * 腾讯元宝（yuanbao.tencent.com）正文通道：HTTP SSE。
 *   - 快速回答：帧 data:{"type":"text","msg":"<token>"}（delta 逐 token）→ 取 msg。
 *   - 专家模式 / 深度搜索：帧 data:{"type":"deepSearchAgent","contents":[{"type":"text","text":"<增量>","title":"正在处理",...}]}
 *     → 取 contents 里 type==='text' 元素的 text（按元素 type 过滤，排除 title 等步骤状态噪声），
 *       返回该帧增量，由 chunkMode:'delta' 拼成完整答案（170 帧增量拼接实测可得可读正文）。
 *   - 控制帧 {"type":"text"}（无 msg）/ agentCapabilities / tips / meta → 返回 null，跳过。
 *   - ⚠️ Risk③ 守卫（2026-08-28，2026-09-09 扩展）：
 *     仅接受「type==='text' 的 msg」与「type==='deepSearchAgent' 且 contents[].type==='text' 的 text」。
 *     深度思考/检索模式若改用同结构 {"type":"reasoning"|"search","msg":...} 帧下发，朴素 getByPath('msg')
 *     会把它拼进正文 → 污染；故显式 type 过滤零成本结构性排除。若思考帧也用 type:'text' 仅 msg 内容不同，
 *     本守卫失效，须真机深度思考复测（硬门槛）验证，不能靠加过滤解决。
 *   - ⚠️ CP1252 双重编码由 ResponseListener 统一调用的 decodeBodyBuffer 自动启发式还原（含 CJK 才采纳）。
 */
function yuanbaoContentExtractor(chunk: any): string | null {
  // 快速回答 / delta 文本帧
  if (chunk?.type === 'text') {
    const m = chunk?.msg;
    return typeof m === 'string' && m.length > 0 ? m : null;
  }
  // 专家模式 / 深度搜索：deepSearchAgent 帧，contents[] 中 type==='text' 元素承载正文增量
  if (chunk?.type === 'deepSearchAgent' && Array.isArray(chunk?.contents)) {
    let out = '';
    for (const c of chunk.contents as any[]) {
      if (c && c.type === 'text' && typeof c.text === 'string' && c.text.length > 0) {
        out += c.text;
      }
    }
    return out.length > 0 ? out : null;
  }
  return null;
}

export const YUANBAO_PROTOCOL: ProtocolConfig = {
  type: 'http-sse',
  host: 'yuanbao.tencent.com',
  pathnamePattern: /^\/api\/chat\/[A-Za-z0-9]+$/, // conversationId 动态段
  endMarker: '[DONE]',
  contentExtractor: yuanbaoContentExtractor, // Risk③：替换原 contentFieldPath:'msg'
  // 提取后剔除引用占位符 []\(\@replace=N\)（primary 下裸奔透出）
  postProcess: stripArtifactReferenceTokens,
  chunkMode: 'delta',
  requestBodyHasPrompt: true,
  encrypted: false,
};

export const PROTOCOLS: Record<string, ProtocolConfig> = {
  qwen: QWEN_PROTOCOL,
  deepseek: DEEPSEEK_PROTOCOL,
  claude: CLAUDE_PROTOCOL,
  chatgpt: CHATGPT_PROTOCOL,
  gemini: GEMINI_PROTOCOL,
  qianwen: QIANWEN_PROTOCOL, // 新增：国内版，与 qwen(国际版) 并存不冲突
  yuanbao: YUANBAO_PROTOCOL, // 新增
};
