/**
 * 响应体字节解码工具（2026-08-05）。
 *
 * 背景：claude 的 `text/event-stream` 响应缺/错 charset（见 ResponseListener.ts 注释），
 * 导致 Playwright/Chromium 在 materialize `response.body()` 时把**干净 UTF-8 字节按
 * Latin-1/CP1252 读了一遍再 UTF-8 重编码**——即「双重编码」。证据：抓包 `claude-raw-dump.txt`
 * 全文 `reverseCp1252Mojibake` 后 `â€` 残留=0、`明朝` 出现=true；chatgpt/deepseek 同代理同
 * harness 不受影响 → 这是 claude 专属、发生在 `response.body()` 上游的编码损坏。
 *
 * `Buffer.toString('utf8')`（a498ed3 修复）对**干净输入**是正确的；问题是 claude 交给它的
 * 字节已被预先双编码。故此处补一道**防御性还原**：检测到双重编码特征时，把字符串按
 * CP1252 读回原始字节再按 UTF-8 解读，还原出干净正文。
 *
 * ⚠️ 安全边界（必须守住，否则会误伤正常文本）：
 *   - 已干净的中文/英文/ASCII 串绝不被改动（检测条件要求「原串无 CJK 但含高位字节对」，
 *     且还原后「出现 CJK」——只有被双编码的中文才满足）。
 *   - 仅当检测到双重编码特征才还原；否则原样返回，零副作用。
 */

/** CP1252 解码表（字节 → 字符），仅 0x80-0x9F 与 latin1 不同，其余按 latin1 身份映射 */
const CP1252_DECODE: Record<number, string> = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡',
  0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž',
  0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—',
  0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ',
};

/** CP1252 反向映射（字符 → 原始字节），用于把 mojibake 串还原为原始字节后再按 UTF-8 解读 */
const CP1252_ENCODE: Record<string, number> = Object.fromEntries(
  Object.entries(CP1252_DECODE).map(([b, ch]) => [ch, Number(b)]),
);

/** CJK 统一表意文字区（含常用扩展），用于判定「是否为干净中文」 */
const CJK_RE = /[一-鿿㐀-䶿]/;

/**
 * 把 mojibake 字符串（UTF-8 串被当 CP1252/Latin-1 读后产生）还原为原始字节，再按 UTF-8 解读。
 * 与 capture-claude-raw.ts 中的实现一致，已用 claude-raw-dump.txt 全量验证（残留 mojibake=0）。
 */
export function reverseCp1252Mojibake(moji: string): string {
  const bytes: number[] = [];
  for (const ch of moji) {
    const code = ch.codePointAt(0)!;
    if (code <= 0xff) {
      bytes.push(code); // 普通 latin1 字符：字节即其低 8 位
    } else if (ch in CP1252_ENCODE) {
      bytes.push(CP1252_ENCODE[ch]); // € "" – — 等 CP1252 专属字符：还原成原始单字节
    } else {
      // 无法映射（理论上不应出现于纯双编码产物）：保留原字符 UTF-8 编码，避免丢失
      for (const bb of Buffer.from(ch, 'utf8')) bytes.push(bb);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** 是否含「UTF-8 多字节被当 Latin-1 读」的高位字节对特征（双重编码的强信号） */
function hasDoubleEncodeSignature(s: string): boolean {
  // 经典信号：â€" / â€œ 等（E2 80 xx 被误读为 â € "），近零误报
  if (/â€/.test(s)) return true;
  // 中文双编码产物里大量出现「C2-FF 区间字符紧跟 80-BF 区间字符」的字节对
  if (/[ÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿ][\u0080-\u00bf]/.test(s)) {
    return true;
  }
  return false;
}

/**
 * 把响应体原始 Buffer 解码为字符串，并防御性还原 claude 专属的双重编码损坏。
 *
 * 流程：
 *   1. 先按 UTF-8 解读（对干净输入 100% 正确，a498ed3 的修复保留）。
 *   2. 仅当「原串无 CJK 但含双重编码特征，且还原后出现 CJK」时才用还原结果替换——
 *      这条判别对正常中文/英文/ASCII 串是恒等变换，绝不会误伤。
 */
export function decodeBodyBuffer(buf: Buffer): string {
  const utf8 = buf.toString('utf8');
  if (!utf8) return utf8;

  // 已是干净中文（含 CJK）→ 无需处理，避免任何副作用
  if (CJK_RE.test(utf8)) return utf8;

  if (!hasDoubleEncodeSignature(utf8)) return utf8;

  const recovered = reverseCp1252Mojibake(utf8);
  // 还原后确实出现了干净中文，且与原串不同 → 采用还原结果
  if (recovered !== utf8 && CJK_RE.test(recovered)) return recovered;

  return utf8;
}
