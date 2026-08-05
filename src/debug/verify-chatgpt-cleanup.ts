/**
 * chatgptCleanup 离线确定性验证（无需 headed）。
 *
 * 目标：证明清洗逻辑对「引用/生成注解 token 在不同 chunk 截断位置」都稳健——
 * 不仅用手头那一份真实 dump（它来自非 tool-use 会话，不含这些 token），
 * 而是构造多个合成样本，覆盖不同的跨 chunk 截断形态：
 *   A) token 完整、无截断（基线）
 *   B) opener 落在被丢弃的结构化消息、仅 closer 残片黏进正文（真实观测到的「进行news26<CL>优化」）
 *   C) 截断紧贴 opener 之后（opener 残留在上一块末尾）
 *   D) 截断在 payload 中段（跨两块拼接后仍是完整 token）
 *   E) 多个相邻 token + genui 标记
 *   G) token 占位留下的 >=3 连续空行压缩为 2
 *
 * 断言：输出不含任何 U+E000–U+E2FF 字符；不含 turn0/news26 之类残片；
 *       正文句子保持完整（断句未损）；complete=true（body 含 [DONE]）。
 */
import { CHATGPT_PROTOCOL, chatgptCleanup } from '../network/protocols.js';
import { parseProtocol } from '../network/parsers.js';

// 私有区注解字符（U+E200 opener / U+E202 separator / U+E201 closer），用码点构造避免源码编码风险
const OP = String.fromCharCode(0xe200);
const SE = String.fromCharCode(0xe202);
const CL = String.fromCharCode(0xe201);
const PUA_RANGE = new RegExp('[\\uE000-\\uE2FF]'); // 检测任意 PUA 注解残留

// 每个 body 末尾补 data: [DONE]，对齐真实流（否则 complete=false）
function bodyFromV(vs: string[]): string {
  return vs.map((v) => `data: ${JSON.stringify({ v })}`).join('\n') + '\ndata: [DONE]';
}

let allPass = true;

function check(name: string, body: string, expectedClean: string): void {
  const { text, complete } = parseProtocol(CHATGPT_PROTOCOL, body);
  const hasPua = PUA_RANGE.test(text);
  const hasResidue = /turn0|news26|search4|lTBE/.test(text);
  const textOk = text === expectedClean;
  const pass = !hasPua && !hasResidue && textOk && complete;
  if (!pass) allPass = false;
  console.log(
    `${pass ? '✅' : '❌'} ${name}` +
      (pass
        ? ''
        : `\n   out=${JSON.stringify(text)}\n   exp=${JSON.stringify(expectedClean)}` +
          `\n   hasPua=${hasPua} hasResidue=${hasResidue} textOk=${textOk} complete=${complete}`),
  );
}

// A) 完整 token，无截断（单换行分隔段落）
check(
  'A 完整token',
  bodyFromV([
    '今天上海天气如下：\n',
    `${OP}genui${SE}lTBE${CL}`,
    '今天（8月4日）比较炎热。\n',
    `${OP}cite${SE}turn0news26${CL}`,
    '阿里发布Qwen模型。',
  ]),
  '今天上海天气如下：\n今天（8月4日）比较炎热。\n阿里发布Qwen模型。',
);

// B) 真实观测形态：opener 被丢弃，仅 closer 残片黏进正文
check(
  'B 跨chunk断句(真实)',
  bodyFromV(['对部分门店进行', `news26${CL}优化，以应对`, '中国市场竞争环境变化。']),
  '对部分门店进行优化，以应对中国市场竞争环境变化。',
);

// C) 截断紧贴 opener 之后
check(
  'C 截断在opener后',
  bodyFromV(['对部分门店进行', `${OP}`, `cite${SE}turn0news26${CL}优化，以应对`]),
  '对部分门店进行优化，以应对',
);

// D) 截断在 payload 中段（两块拼接后仍是完整 token）
check(
  'D 截断在payload中段',
  bodyFromV(['对部分门店进行', `${OP}cite${SE}turn0ne`, `ws26${CL}优化，以应对`]),
  '对部分门店进行优化，以应对',
);

// E) 多个相邻 token + genui（单换行分隔）
check(
  'E 多token相邻',
  bodyFromV([
    '要点：\n',
    `${OP}cite${SE}turn0news1${CL}${OP}genui${SE}lTBE${CL}`,
    'AI持续迭代。\n',
    `${OP}cite${SE}turn0news26${CL}`,
    '三星优化业务布局。',
  ]),
  '要点：\nAI持续迭代。\n三星优化业务布局。',
);

// G) token 占位留下的 >=3 连续空行压缩为 2（真实观测：genui token 夹在两 \n\n 之间）
check(
  'G 空行压缩',
  bodyFromV(['天气如下：\n\n', `${OP}genui${SE}lTBE${CL}`, '\n\n比较炎热。']),
  '天气如下：\n\n比较炎热。',
);

// 单测 chatgptCleanup 本身（绕过 parser，直接验证清洗函数）
{
  const inStr = `进行news26${CL}优化`;
  const out = chatgptCleanup(inStr);
  const pass = out === '进行优化' && !PUA_RANGE.test(out);
  if (!pass) allPass = false;
  console.log(`${pass ? '✅' : '❌'} F chatgptCleanup直接调用  out=${JSON.stringify(out)}`);
}

// ===== 反向检查（Claude 复审要求）：确认真实字母数字内容不被误吞 =====
// 构造「opener 被丢弃、仅 closer 残片黏进正文」的病态，验证收紧后的 Rule 2 不会吃掉真实实体。
// R1) 型号名 iPhone 17（大写 + 空格）紧贴 lone closer → 必须保留
check('R1 型号名保留', bodyFromV(['iPhone 17', `${CL} 后续文字`]), 'iPhone 17 后续文字');

// R2) 股票代码 NVDA（全大写）紧贴 lone closer → 必须保留
check('R2 股票代码保留', bodyFromV(['NVDA', `${CL} 是当前代码`]), 'NVDA 是当前代码');

// R3) 纯数字日期 2026（无字母开头）紧贴 lone closer → 必须保留（Rule 2 要求小写字母开头）
check('R3 日期数字保留', bodyFromV(['2026年', `${CL} 财报发布`]), '2026年 财报发布');

// R4) 空格分隔的小写词（非紧贴中文）紧贴 lone closer → 边界守卫保护，必须保留
check('R4 空格分隔小写词保留', bodyFromV(['型号 abc', `${CL} 已发布`]), '型号 abc 已发布');

// R5) 已知残余局限：纯小写真实词「abc」紧贴中文后、无空格、紧贴 lone closer
//     → 当前 Rule 2 会把它当残片删掉（与 news26 形态不可区分）。真实 chatgpt 流极少出现此形态，
//     且引用映射已另排期；真机复测须留意此类边界。此用例固化当前行为，防止回归时悄悄扩大误伤面。
{
  const inStr = `型号abc${CL} 已发布`;
  const out = chatgptCleanup(inStr);
  const pass = out === '型号 已发布' && !PUA_RANGE.test(out);
  if (!pass) allPass = false;
  console.log(`${pass ? '✅' : '❌'} R5 残余局限(abc被当残片)  out=${JSON.stringify(out)}`);
}

// R6 复现 retest-a3 尾部：跨 chunk 撕裂导致「无 closer」引用 id 残片（0news22，
//   源自 turn0newsNN 被撕裂、closer 丢失）→ Rule 2c 必须删掉；真实正文须接上。
check(
  'R6 无closer引用残片',
  bodyFromV(['美国、中国、商业公司的', '0news22', '后续正文']),
  '美国、中国、商业公司的后续正文',
);

// R7 反向：英文短语中的 news（后无紧贴数字）不受任何规则影响，必须完整保留
check('R7 英文news词保留', bodyFromV(['See the latest news', ' and updates.']), 'See the latest news and updates.');

// R8 残余局限：真实内容若恰为「中文 + news + 数字」紧贴（如 最新news2026），
//     会被 Rule 2c 当成无 closer 引用残片删掉（与 0news22 形态不可区分）。
//     真实 chatgpt 流极少见，引用映射已另排期；真机复测留意。固化当前行为防回归扩大误伤。
{
  const inStr = '最新news2026发布';
  const out = chatgptCleanup(inStr);
  const pass = out === '最新发布' && !PUA_RANGE.test(out);
  if (!pass) allPass = false;
  console.log(`${pass ? '✅' : '❌'} R8 残余局限(news+数字被当残片)  out=${JSON.stringify(out)}`);
}

console.log(allPass ? '\nALL_PASS ✅' : '\nSOME_FAIL ❌');
process.exit(allPass ? 0 : 1);
