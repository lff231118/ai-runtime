// #189-A 门禁逻辑 headless 验证（镜像 BaseWebChatAdapter.captureAnswer 的 netLongEnough 判定）
// 不依赖浏览器/Playwright，仅验证判定谓词在四类场景下的行为是否符合设计。
// 运行：node_modules/.bin/tsx src/debug/verify-189a-guard.ts

const MIN_NET_TEXT_LEN = 50; // 与 BaseWebChatAdapter.ts 保持一致

function netLongEnough(netText: string | null, selText: string): boolean {
  const netLen = netText ? netText.length : 0;
  const selLen = selText.length;
  return netLen >= MIN_NET_TEXT_LEN && (selLen === 0 || netLen >= selLen * 0.5);
}

// 判定后实际返回的文本（镜像 captureAnswer：true→netText，false→回退 selText）
function resolvedText(netText: string | null, selText: string): string {
  return netLongEnough(netText, selText) ? (netText ?? '') : selText;
}

interface Case {
  name: string;
  net: string | null;
  sel: string;
  expectUseNet: boolean; // 预期是否采用网络文本
  expectResolvedNonEmpty: boolean; // 预期最终返回文本非空（内容不丢）
}

const cases: Case[] = [
  {
    name: '千问搜索6字中间态 vs 1282字DOM',
    net: '网页搜索完成',
    sel: '一'.repeat(1282),
    expectUseNet: false,
    expectResolvedNonEmpty: true, // 回退到 DOM 1282 字，内容完整
  },
  {
    name: '元宝19字假完成态 vs 1000字DOM',
    net: '搜索完成，正在整理回复内容'.slice(0, 19),
    sel: '一'.repeat(1000),
    expectUseNet: false,
    expectResolvedNonEmpty: true,
  },
  {
    name: '正常回复 netText=selText(≥60字) — 超过下限应被网络采用',
    net: '这是一段足够长的正常回答内容，用于验证网络文本在超过五十字阈值时能够被门禁正确放行采用，而不被误杀，确保主要功能零回归。',
    sel: '这是一段足够长的正常回答内容，用于验证网络文本在超过五十字阈值时能够被门禁正确放行采用，而不被误杀，确保主要功能零回归。',
    expectUseNet: true,
    expectResolvedNonEmpty: true,
  },
  {
    name: '短合法答案(1字) — 绝对下限拦，回退DOM内容一致',
    net: '2',
    sel: '2',
    expectUseNet: false,
    expectResolvedNonEmpty: true, // 回退 selText='2'，内容正确（仅 source 标签变 network-fallback）
  },
  {
    name: 'DOM空 + 网络仅6字垃圾 — selLen=0短路但绝对下限拦 → 返回空(诚实)',
    net: '网页搜索完成',
    sel: '',
    expectUseNet: false,
    expectResolvedNonEmpty: false, // 行为变化：原返回6字垃圾，现返回空（空比假数据诚实）
  },
  {
    name: 'DOM空 + 网络真长文(80字) — selLen=0短路采用网络',
    net: '一'.repeat(80),
    sel: '',
    expectUseNet: true,
    expectResolvedNonEmpty: true,
  },
];

let allPass = true;
for (const c of cases) {
  const useNet = netLongEnough(c.net, c.sel);
  const resolved = resolvedText(c.net, c.sel);
  const nonEmpty = resolved.length > 0;
  const ok = useNet === c.expectUseNet && nonEmpty === c.expectResolvedNonEmpty;
  if (!ok) allPass = false;
  console.log(
    `${ok ? 'PASS' : 'FAIL'} | ${c.name} | netLen=${(c.net ?? '').length} selLen=${c.sel.length} ` +
      `=> useNet=${useNet} resolvedLen=${resolved.length} (expect useNet=${c.expectUseNet}, nonEmpty=${c.expectResolvedNonEmpty})`,
  );
}
console.log(allPass ? '\n✅ ALL PASS' : '\n❌ SOME FAIL');
process.exit(allPass ? 0 : 1);
