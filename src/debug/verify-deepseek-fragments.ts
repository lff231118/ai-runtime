/**
 * 离线确定性验证：deepseek 首字丢失根因 + 位置守卫（结构性防护）。
 *
 * 根因：deepseek 流首块是 object-v 帧（`v.response.fragments[].content` 承载种子正文），
 * 朴素 extractor 把 `v` 为对象视为「非内容」丢弃 → 首块正文丢失（表现「首字没、其余全在」）。
 *
 * 修复 + 位置守卫（Claude 建议）：object-v 帧的种子抽取只允许在「尚未输出任何 string-v 增量」时发生；
 * 一旦进入增量阶段，后续任何 object-v 帧一律丢弃（防周期性快照式 object-v 重复计数）。
 *
 * 本脚本用真实抓包 + 合成帧，验证：
 *  1) 真实 dump 经修正 extractor 后以「秋天」开头（而非「日照」），且含「日照缩短」；
 *  2) 合成帧：种子 object-v → 抽取；string-v 增量后 → 后续 object-v 被位置守卫丢弃，不重复计数。
 * 无需 headed，确定性。
 */
import { readFileSync } from 'node:fs';
import { parseProtocol } from '../network/parsers.js';
import {
  DEEPSEEK_PROTOCOL,
  deepseekContentExtractor,
  resetDeepseekSeedState,
} from '../network/protocols.js';

const DUMP = 'data/protocol-probe/deepseek-raw-dump.txt';

// ── 场景 1：真实抓包（经完整 parseProtocol，含 resetExtractor 入口重置） ──
const body = readFileSync(DUMP, 'utf8');
const real = parseProtocol(DEEPSEEK_PROTOCOL, body);
console.log('=== 场景 1：真实抓包 deepseek-raw-dump.txt ===');
console.log('  前 30 字:', JSON.stringify(real.text.slice(0, 30)));
console.log('  总长度:', real.text.length, ' complete:', real.complete);
console.log('  断言:');
console.log('    以「秋天」开头（救回种子帧）:', real.text.startsWith('秋天') ? 'PASS ✅' : 'FAIL ❌');
console.log('    含「日照缩短」（种子+增量衔接）:', real.text.includes('日照缩短') ? 'PASS ✅' : 'FAIL ❌');
console.log('');

// ── 场景 2：位置守卫（合成帧，直接驱动有状态 extractor） ──
// 序列：种子 object-v(SEED) → string-v(APPLE) → 增量后 object-v(DUPLICATE, 应丢弃) → string-v(BANANA)
const seedFrame = { v: { response: { fragments: [{ content: 'SEED' }] } } };
const inc1 = { v: 'APPLE' };
const lateObjectV = { v: { response: { fragments: [{ content: 'DUPLICATE' }] } } }; // 增量后的快照式 object-v
const inc2 = { v: 'BANANA' };

resetDeepseekSeedState();
let synth = '';
for (const f of [seedFrame, inc1, lateObjectV, inc2]) {
  const out = deepseekContentExtractor(f);
  if (out != null) synth += out;
}
console.log('=== 场景 2：位置守卫（合成帧序列）===');
console.log('  拼接结果:', JSON.stringify(synth));
console.log('  断言:');
console.log('    含 SEED（种子帧抽取）:', synth.includes('SEED') ? 'PASS ✅' : 'FAIL ❌');
console.log('    含 APPLE+BANANA（增量保留）:', synth.includes('APPLE') && synth.includes('BANANA') ? 'PASS ✅' : 'FAIL ❌');
console.log('    不含 DUPLICATE（增量后 object-v 被丢弃）:', !synth.includes('DUPLICATE') ? 'PASS ✅' : 'FAIL ❌');
console.log('');

const allPass =
  real.text.startsWith('秋天') &&
  real.text.includes('日照缩短') &&
  synth.includes('SEED') &&
  synth.includes('APPLE') &&
  synth.includes('BANANA') &&
  !synth.includes('DUPLICATE');

console.log(allPass ? 'ALL_PASS ✅' : 'SOME_FAIL ❌');
process.exit(allPass ? 0 : 1);
