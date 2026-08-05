/**
 * 网络层监听方案 —— 协议配置子结构（提案 §2.2，配置驱动、非类继承）。
 *
 * 差异全部用 ProtocolConfig 字段表达，新增 Provider = 填一份 config，零 parser 类代码。
 * 通用 parser 按 `type` 自动选择分支；gemini 等私有结构用 `contentExtractor` 函数表达，
 * 仍属「配置」范畴，不是新写一个 parser 类。
 */

export type ProtocolType = 'http-sse' | 'http-json' | 'websocket';

export type ChunkMode = 'delta' | 'cumulative';

/** 思维链 / thinking 过滤：仅采信阶段字段值在 accept 列表内的块（如 qwen 跳过 thinking_summary） */
export interface ContentGuard {
  /** JSON 路径到「阶段/类型」字段，如 `choices[0].delta.phase` 或 `delta.type` */
  phaseField?: string;
  /** 仅当阶段字段值在该列表内才采信本块内容 */
  phaseAccept?: string[];
  /** 跳过首块（结构与后续不同，如首块带 role 无 content） */
  skipFirstChunk?: boolean;
}

export interface ProtocolConfig {
  type: ProtocolType;

  /**
   * host 精确匹配字符串，或正则。
   * 如 `'chat.qwen.ai'` 或 `/claude\.ai$/`。
   */
  host: string | RegExp;

  /**
   * pathname 正则（禁止整串 URL 全等比对）。
   * 各家 URL 都带动态段：qwen 带 `?chat_id=<uuid>` 查询参数，claude 的 pathname 内有两个
   * `<uuid>` 动态段。一律用 pathname 正则，配合 host 校验。
   */
  pathnamePattern: RegExp;

  /**
   * 结束标记：字符串（子串匹配）或正则。
   * chatgpt=`[DONE]`、claude=`message_stop`、deepseek=`/^event:\s*close/m`、qwen=`/"status"\s*:\s*"finished"/i`。
   * gemini 等无显式标记时省略 → 靠连接关闭判定完成（响应流关闭即完整）。
   */
  endMarker?: string | RegExp;

  /**
   * 取正文的 JSON 路径，如 `choices[0].delta.content`。
   * 复杂结构（如 gemini 二次序列化）改用 `contentExtractor`。
   */
  contentFieldPath?: string;

  /**
   * 复杂结构专用提取函数，优先于 `contentFieldPath`。
   * 用于 gemini：遍历二次序列化后的内层结构，定位 `rc_*` 条目正文。
   */
  contentExtractor?: (chunk: any) => string | null;

  /**
   * 有状态提取器的重置钩子（可选）。当 contentExtractor 依赖跨块位置状态
   * （如 deepseek 的「object-v 种子帧仅在增量阶段前抽取」位置守卫）时，
   * 必须在每次 parseProtocol 入口调用此钩子重置状态。parseSSE 自动在循环前调用。
   */
  resetExtractor?: () => void;

  /**
   * 提取后清洗钩子（可选）。在 parseProtocol 返回前对拼好的正文做最终修正。
   * 用于 chatgpt：其流把引用/生成标记以私有区(PUA)字符包裹的内联 token 嵌进正文
   * （如 U+E200…U+E201 包裹的 `cite`/`genui` 注解）。shadow 下 selText 将其解析成干净
   * [1] 引用；primary 下若直接采用 netText 会裸奔成乱码，且 token 跨 chunk 边界被斩断时
   * 会造成断句损坏。此钩子按字符层稳健清洗这些 token。仅 chatgpt 设置，不污染其他 provider。
   */
  postProcess?: (text: string) => string;

  chunkMode: ChunkMode;

  contentGuard?: ContentGuard;

  /**
   * 请求体是否含 prompt 原文（主匹配依据仍是「时间窗 + URL + POST + 取首个」，
   * 此字段仅记录 Step 0 侦察结论，prompt 子串匹配不可靠，降级为辅）。
   */
  requestBodyHasPrompt?: boolean;

  /**
   * Step 0 侦察结论：响应体是否加密/混淆。
   * true → 该 Provider 强制走选择器主路径，网络方案不可行。
   */
  encrypted?: boolean;

  /**
   * Google 私有分块格式（`)]}'` 前缀 + 「十进制长度行 + JSON 数组行」交替，正文二次序列化）。
   * 仅 gemini 用。此时 `type` 仍为 `'http-json'`，但 parser 走专用分支。
   */
  googleChunk?: boolean;
}
