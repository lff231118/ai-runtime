/**
 * 通用 Parser 抽象（提案 §2.2）。按 ProtocolConfig.type 自动选择分支：
 *   - http-sse       → 逐 `data:` 行 JSON 解析，过 contentGuard，按 chunkMode 拼接
 *   - http-json      → 一次性 JSON.parse（googleChunk 为 true 时走 Google 私有分块分支）
 *   - websocket      → 本期暂缓（Step 0 未发现 WS Provider；真要抓需 CDP，复杂度高）
 *
 * 不写每 Provider 一个 parser 类：差异全部由 ProtocolConfig 字段（含 contentExtractor 函数）表达。
 */

import { ProtocolConfig } from './types.js';
import { getByPath } from './jsonPath.js';

export interface ParseResult {
  /** 提取出的正文（尽力值；解析失败时也可能返回已拼出的部分） */
  text: string;
  /** 是否判定为完成（命中 endMarker，或无 endMarker 时靠连接关闭） */
  complete: boolean;
  /**
   * 解析过程异常（类型 X：我方解析问题，非对方中断）。
   * 上层据此决定 fallback 选择器救回，而非当作内容完整。
   */
  parseError?: Error;
}

/** 规范化 content 值：字符串原样、数组 join、数字/布尔转字符串、其余返回 null */
function normalizeContent(v: any): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : '')).join('');
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

function extractContent(chunk: any, cfg: ProtocolConfig): string | null {
  if (cfg.contentExtractor) return cfg.contentExtractor(chunk);
  if (!cfg.contentFieldPath) return null;
  return normalizeContent(getByPath(chunk, cfg.contentFieldPath));
}

/** 思维链 / thinking 过滤：无阶段信息 → 采信（不误杀首块）；阶段不在 accept → 跳过 */
function passesGuard(chunk: any, cfg: ProtocolConfig): boolean {
  const g = cfg.contentGuard;
  if (!g || !g.phaseField) return true;
  const phase = getByPath(chunk, g.phaseField);
  if (phase === undefined || phase === null) return true;
  return g.phaseAccept ? g.phaseAccept.includes(phase) : true;
}

export function matchesEndMarker(body: string, endMarker?: string | RegExp): boolean {
  if (!endMarker) return true; // 无显式标记（如 gemini）→ 连接关闭即完成
  return typeof endMarker === 'string' ? body.includes(endMarker) : endMarker.test(body);
}

/**
 * SSE 解析：逐行扫描，仅处理 `data:` 行（`event:` 行不直接解析，结束标记靠整段 body 级正则判定，
 * 因此 chatgpt 的 `data: [DONE]`、deepseek 的 `event: close` 都能被 endMarker 命中）。
 */
export function parseSSE(cfg: ProtocolConfig, body: string): ParseResult {
  cfg.resetExtractor?.(); // 有状态提取器入口重置（如 deepseek 位置守卫）
  let acc = '';
  let cum = '';
  let first = true;
  const lines = body.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;

    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      continue;
    }

    if (first && cfg.contentGuard?.skipFirstChunk) {
      first = false;
      continue;
    }
    first = false;

    if (!passesGuard(json, cfg)) continue;
    const c = extractContent(json, cfg);
    if (c == null) continue;

    if (cfg.chunkMode === 'cumulative') {
      if (c.length > cum.length) cum = c;
    } else {
      acc += c;
    }
  }

  const complete = matchesEndMarker(body, cfg.endMarker);
  const text = cfg.chunkMode === 'cumulative' ? cum : acc;
  return { text, complete };
}

/**
 * Google 私有分块格式（gemini）：
 *   `)]}'` 前缀 + 换行后「十进制长度行 + 等长 JSON 数组行」交替。
 *   每个 JSON 数组形如 `["wrb.fr", null, "<内层 JSON 字符串>"]`，内层字符串二次序列化。
 *
 * 不依赖脆弱的「字节级长度行」切分（实测长度行会把下一帧的首位数字裹入，导致精确切片越界），
 * 改为正则直接抽取所有 `wrb.fr` 包装层的内层字符串，对长度行格式变化鲁棒。
 * chunkMode=cumulative → 取所有块中最长正文。
 */
export function parseGoogleChunk(cfg: ProtocolConfig, body: string): ParseResult {
  const idx = body.indexOf(")]}'");
  const s = idx >= 0 ? body.slice(idx + 4) : body;

  // 抽取每个 ["wrb.fr",null,"<内层(已转义)JSON 字符串>"] 的内层内容
  const WRAPPER = /\["wrb\.fr",null,"((?:[^"\\]|\\.)*)"\]/g;
  let cum = '';
  let m: RegExpExecArray | null;
  while ((m = WRAPPER.exec(s)) !== null) {
    // m[1] 是转义后的内层字符串内容 → 用引号包裹后 JSON.parse 还原为真实字符串
    let innerStr: string;
    try {
      innerStr = JSON.parse(`"${m[1]}"`);
    } catch {
      continue;
    }
    let inner: any;
    try {
      inner = JSON.parse(innerStr);
    } catch {
      continue;
    }
    const c = cfg.contentExtractor ? cfg.contentExtractor(inner) : extractContent(inner, cfg);
    if (c && c.length > cum.length) cum = c;
  }

  // 无 endMarker → 连接关闭即完整
  return { text: cum, complete: matchesEndMarker(body, cfg.endMarker) };
}

/** 一次性 JSON（非流式 http-json，无 googleChunk） */
function parseOneShot(cfg: ProtocolConfig, body: string): ParseResult {
  try {
    const json = JSON.parse(body);
    const c = extractContent(json, cfg);
    return { text: c ?? '', complete: matchesEndMarker(body, cfg.endMarker) };
  } catch (e) {
    return { text: '', complete: false, parseError: e as Error };
  }
}

/** 按 type 派发 */
export function parseProtocol(
  cfg: ProtocolConfig,
  body: string,
  opts?: { skipPostProcess?: boolean },
): ParseResult {
  if (cfg.encrypted) {
    return { text: '', complete: false, parseError: new Error('encrypted body — 网络方案不可行') };
  }
  if (cfg.type === 'websocket') {
    return { text: '', complete: false, parseError: new Error('websocket 本期暂缓（需 CDP Network 域）') };
  }
  let result: ParseResult;
  if (cfg.type === 'http-json') {
    result = cfg.googleChunk ? parseGoogleChunk(cfg, body) : parseOneShot(cfg, body);
  } else {
    result = parseSSE(cfg, body);
  }
  // 提取后清洗（如 chatgpt 内联注解 token）。单一收口点，对所有 type 统一生效。
  // 跨响应累积场景（ResponseListener 累积修复）下，清洗应在「拼接全部响应体之后」统一做一次，
  // 故提供 skipPostProcess 让累积层自行在收尾时调用一次，避免分批改写破坏跨块 token 完整性。
  if (cfg.postProcess && result.text && !opts?.skipPostProcess) {
    result.text = cfg.postProcess(result.text);
  }
  return result;
}
