/**
 * 离线验证 chatgpt 提取器的「路径过滤」：
 *   只采信文本 part（/message/content/parts/0）的 append，跳过图片/多媒体 part（parts/1+）的元数据帧。
 *   复现两份 retest dump 的两种病态（blob 在开头 / blob 在句中），断言图片元数据被丢弃、
 *   文本与真实实体（NVDA / iPhone / 2026）完整保留。
 *
 * 运行（无需浏览器，纯离线确定性）：
 *   cd /d d:\vscodeworkefile\workbuddy\ai-runtime
 *   set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
 *   node_modules\.bin\tsx.cmd src\debug\verify-chatgpt-path-filter.ts
 */
import { parseSSE } from '../network/parsers.js';
import { CHATGPT_PROTOCOL, chatgptCleanup } from '../network/protocols.js';

let allPass = true;
const fail = (msg: string) => {
  allPass = false;
  console.log(`❌ ${msg}`);
};
const ok = (msg: string) => console.log(`✅ ${msg}`);

/** 把若干 chunk 组装成 chatgpt SSE body（data: 行 + [DONE]） */
function sse(chunks: any[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}`).join('\n') + '\n' + 'data: [DONE]\n';
}

const TEXT_PART = '/message/content/parts/0';
const IMG_PART = '/message/content/parts/1';

// T1 纯文本（正常形态）：文本 part 续传 + 无 p 续传块继承
{
  const body = sse([
    { p: TEXT_PART, o: 'append', v: '以下基于英伟达（NVIDIA，NVDA）最近一个财季。' },
    { v: 'NVDA 股价约 200 美元。' }, // 无 p 续传，继承文本 part
  ]);
  const r = parseSSE(CHATGPT_PROTOCOL, body);
  const pass = r.text === '以下基于英伟达（NVIDIA，NVDA）最近一个财季。NVDA 股价约 200 美元。';
  if (!pass) fail(`T1 纯文本续传：got=${JSON.stringify(r.text)}`);
  else ok('T1 纯文本续传（无 p 继承文本 part）');
}

// T2 病态 A：图片元数据 blob 在开头（p=图片 part）→ 必须丢弃
{
  const blob = '{"prompt":["Santa Clara","NVIDIA Blackwell GPU AI chip","Jensen Huang NVIDIA CEO"],"aspect_ratio":"16:9"}';
  const body = sse([
    { p: IMG_PART, o: 'append', v: blob },
    { p: TEXT_PART, o: 'append', v: '以下基于英伟达（NVIDIA，NVDA）最近一个财季数据与近期市场表现进行总结。' },
    { p: TEXT_PART, o: 'append', v: 'NVDA 股价大约维持在 200 美元上下区域震荡。' },
  ]);
  const r = parseSSE(CHATGPT_PROTOCOL, body);
  const pass =
    !r.text.includes('16:9') &&
    !r.text.includes('aspect_ratio') &&
    !r.text.includes('Santa Clara') &&
    r.text.includes('NVDA') &&
    r.text.startsWith('以下基于英伟达');
  if (!pass) fail(`T2 blob在开头：got=${JSON.stringify(r.text)}`);
  else ok('T2 图片 blob 在开头被丢弃（NVDA / 正文保留）');
}

// T3 病态 B：图片元数据 blob 在句中（p=图片 part）→ 必须丢弃，且正文不断裂
{
  const body = sse([
    { p: TEXT_PART, o: 'append', v: '该系列延续 Pro ' },
    { p: IMG_PART, o: 'append', v: '{"aspect_ratio":"16:9"}' },
    { p: TEXT_PART, o: 'append', v: ' Pro Max 双旗舰策略，同时加入 iPhone Air。' },
  ]);
  const r = parseSSE(CHATGPT_PROTOCOL, body);
  const pass =
    !r.text.includes('16:9') &&
    !r.text.includes('aspect_ratio') &&
    r.text === '该系列延续 Pro  Pro Max 双旗舰策略，同时加入 iPhone Air。' &&
    r.text.includes('iPhone Air');
  if (!pass) fail(`T3 blob在句中：got=${JSON.stringify(r.text)}`);
  else ok('T3 图片 blob 在句中被丢弃（Pro Max / iPhone Air 保留，无 16:9）');
}

// T4 回归：首块为「无 p 续传文本块」也必须保留 —— 真实 chatgpt 流首帧常如此
//   （真实 p 设在更早的骨架对象帧里）。旧逻辑把这类续传块当成「未知块」误吞 →
//   retest-b2 实测 netText 头部被截（1233/4997）。本用例钉死该回归。
{
  const body = sse([
    { v: '正式正文开头' }, // 无 p 续传块（首帧）
    { p: TEXT_PART, o: 'append', v: '后续文本' },
    { v: '再续传' },
  ]);
  const r = parseSSE(CHATGPT_PROTOCOL, body);
  const pass = r.text === '正式正文开头后续文本再续传';
  if (!pass) fail(`T4 首部续传块保留：got=${JSON.stringify(r.text)}`);
  else ok('T4 首部无 p 续传文本块被保留（修复头部截断回归）');
}

// T5 数组形态内混有图片 part op → 仅丢图片 op，无 p op 继承文本上下文
{
  const body = sse([
    { p: TEXT_PART, o: 'append', v: 'A' },
    {
      v: [
        { p: TEXT_PART, o: 'append', v: 'B' },
        { p: IMG_PART, o: 'append', v: '{"aspect_ratio":"16:9"}' },
        { o: 'append', v: 'C' }, // 无 p，继承本块文本上下文
      ],
    },
  ]);
  const r = parseSSE(CHATGPT_PROTOCOL, body);
  const pass = r.text === 'ABC' && !r.text.includes('16:9');
  if (!pass) fail(`T5 数组混part：got=${JSON.stringify(r.text)}`);
  else ok('T5 数组内图片 op 丢弃、无 p op 继承保留（ABC）');
}

// T6 集成（parseProtocol 走完整链路：路径过滤 + postProcess 注解清洗同时生效）
{
  const PUA = 'citeturn0news26'; // 字面 PUA 注解 token（引用标记）
  const body = sse([
    { p: IMG_PART, o: 'append', v: '{"aspect_ratio":"16:9"}' },
    { p: TEXT_PART, o: 'append', v: `英伟达 ${PUA} 股价表现详见下文。` },
    { p: TEXT_PART, o: 'append', v: '2026 年市值在 3 万亿美元附近。' },
  ]);
  const r = parseProtocolText(body);
  const pass =
    !r.includes('16:9') &&
    !r.includes('aspect_ratio') &&
    !/[-]/.test(r) && // 无 PUA 裸字符
    r.includes('英伟达') &&
    r.includes('2026') &&
    r.includes('市值');
  if (!pass) fail(`T6 集成过滤+清洗：got=${JSON.stringify(r)}`);
  else ok('T6 路径过滤 + 注解清洗同时生效（无 16:9 / 无 PUA / 实体保留）');
}

// T7 复现 retest-b3：图片 blob 为「无 p 续传块」形态（v 含机器键 aspect_ratio），
//   与首部文本续传块无法靠 p 区分（retest-b2 的纯路径过滤因此失效）。
//   机器键判别（v.includes('aspect_ratio')）须精准剔除 blob、保留真实文本与首部续传块。
{
  const blob =
    'logo","MetLife Stadium New Jersey 2026 World Cup final venue","Mexico City Stadium 2026 World Cup opening match venue"],"aspect_ratio":"16:9"}';
  const body = sse([
    { v: '## 2026 年世界杯（FIFA World Cup 2026 FIFA World Cup ' }, // 真实文本首部续传块（无 p）
    { v: blob }, // blob 续传块（无 p，含 aspect_ratio）
    { v: '下一届世界杯是 2026 年国际足联世界杯，首次扩军到 48 队。' }, // 真实文本续传块
  ]);
  const r = parseSSE(CHATGPT_PROTOCOL, body);
  const pass =
    !r.text.includes('16:9') &&
    !r.text.includes('aspect_ratio') &&
    !r.text.includes('MetLife') &&
    r.text.startsWith('## 2026 年世界杯') &&
    r.text.includes('下一届世界杯') &&
    r.text.includes('48 队');
  if (!pass) fail(`T7 b3 blob续传块：got=${JSON.stringify(r.text)}`);
  else ok('T7 无 p blob 续传块被机器键判别剔除（真实文本 + 首部续传保留）');
}

/** 走完整 parseProtocol（含 postProcess 清洗），用于集成测试 */
function parseProtocolText(body: string): string {
  // parseProtocol 不在本文件导入以避免循环，直接复用 parseSSE + chatgptCleanup 模拟组合
  const r = parseSSE(CHATGPT_PROTOCOL, body);
  return chatgptCleanup(r.text);
}

console.log(allPass ? '\nALL_PASS ✅' : '\nSOME_FAIL ❌');
process.exit(allPass ? 0 : 1);
