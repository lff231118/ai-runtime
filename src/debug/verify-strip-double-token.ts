/**
 * verify-strip-double-token.ts
 * 回归锁：stripArtifactReferenceTokens 必须【全局】删除同类占位符 ——
 * 同一响应里同类 token 出现 ≥2 次时，第二个也必须被剥离（不可残留透出给调用方）。
 *
 * 背景：2026-08-30 重构时一度丢失正则 g 标志，导致无 g 的 replace 只删首个匹配，
 * 是一处实锤行为回归（旧实现 g 全局删、新实现漏 g 只删首处）。该回归在
 * "每种占位符最多出现一次" 的历史样本上表现无差异，故普通验收测不出，必须此构造数据锁住。
 *
 * 写断言时的坑（2026-08-30 翠花与大缸先后在同处栽过）：期望值必须【显式保留】
 * 被剥离 token 两侧的原文 —— 例如 `前[(t)]中[(t)]后` 剥完应得 `前中后`，
 * 不可误写成 `前后`（漏掉字面量「中」）。任何占位符剥离类测试都适用此规则。
 *
 * 运行：tsx src/debug/verify-strip-double-token.ts
 */
import { stripArtifactReferenceTokens } from '../network/protocols.js';

let failed = 0;
function check(name: string, cond: boolean, got?: string): void {
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    failed++;
    console.error(`  ❌ ${name}${got !== undefined ? ` (got: ${JSON.stringify(got)})` : ''}`);
  }
}

// 1) 千问文档卡片：同一回复出现两个 → 必须全删
{
  const input = '前[(doc_common_card_1)]中[(doc_common_card_2)]后';
  const out = stripArtifactReferenceTokens(input);
  check('doc_common_card 双发全剥', !out.includes('doc_common_card'), out);
  check('doc_common_card 输出纯净', out === '前中后', out);
}

// 2) 元宝 @replace：同一回复出现两个 → 必须全删
{
  const input = 'A[](@replace=0)B[](@replace=1)C';
  const out = stripArtifactReferenceTokens(input);
  check('@replace 双发全剥', !out.includes('@replace'), out);
  check('@replace 输出纯净', out === 'ABC', out);
}

// 3) 混合：多个不同类 + 重复 → 全剥
{
  const input = 'x[(doc_common_card_3)]y[](@replace=2)z[(doc_common_card_4)]w[](@replace=3)';
  const out = stripArtifactReferenceTokens(input);
  check('混合双类双发全剥(卡片)', !out.includes('doc_common_card'), out);
  check('混合双类双发全剥(@replace)', !out.includes('@replace'), out);
  check('混合输出纯净', out === 'xyzw', out);
}

// 4) 翠花 2026-08-30 新样本：video_note_list / mark_underline
{
  const input = '甲[(video_note_list_1)]乙[](@mark_underline=5)丙';
  const out = stripArtifactReferenceTokens(input);
  check('video_note_list 剥离', !out.includes('video_note_list'), out);
  check('mark_underline 剥离', !out.includes('@mark_underline'), out);
  check('新样本输出纯净', out === '甲乙丙', out);
}

// 5) 单发场景（旧实现也正确，作为回归基线）
{
  const input = 'p[(doc_common_card_1)]q[](@replace=0)r';
  const out = stripArtifactReferenceTokens(input);
  check('单发基线纯净', out === 'pqr', out);
}

if (failed > 0) {
  console.error(`\n❌ ${failed} 项失败`);
  process.exit(1);
}
console.log('\n✅ 全部通过：stripArtifactReferenceTokens 全局剥离已锁住（g 标志回归点已覆盖）');
