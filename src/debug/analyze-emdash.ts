#!/usr/bin/env tsx
// 统计 claude 真机复测 JSON 里 em-dash（—, U+2014）在 netText / selText 的出现情况，
// 用于判断 em-dash 在 claude 真实回答中的频率，以及 primary 捕获下是否出现 UTF-8 二次编码乱码。
//
// 用法：tsx src/debug/analyze-emdash.ts <path-to-json>

import * as fs from 'fs';

const path = process.argv[2];
if (!path) {
  console.error('用法: tsx src/debug/analyze-emdash.ts <json-path>');
  process.exit(1);
}

const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
const arr = Array.isArray(raw) ? raw : [raw];
const j = arr[0];

const net: string = (j.netTextFull ?? '') + '';
const sel: string = (j.selTextFull ?? '') + '';

// em-dash U+2014 / en-dash U+2013
const emNet = (net.match(/\u2014/g) ?? []).length;
const emSel = (sel.match(/\u2014/g) ?? []).length;
const enNet = (net.match(/\u2013/g) ?? []).length;
const enSel = (sel.match(/\u2013/g) ?? []).length;

// mojibake 检测：em-dash 的 UTF-8 字节(E2 80 94)被误当 Latin-1 再编码 → â€” (U+00E2 U+20AC U+201D)
const mojiNet = (net.match(/\u00E2\u20AC\u201D/g) ?? []).length;

console.log('FILE:', path);
console.log('  provider:', j.provider, ' netStatus:', j.netStatus, ' similarity:', j.similarity);
console.log('  netLen:', net.length, ' selLen:', sel.length);
console.log('  em-dash (—) net:', emNet, ' sel:', emSel,
  '  net/sel ratio:', emSel ? (emNet / emSel).toFixed(2) : 'n/a');
console.log('  en-dash (–) net:', enNet, ' sel:', enSel);
console.log('  mojibake "â€”" in net:', mojiNet,
  mojiNet ? '  ⚠️ UTF-8 二次编码乱码仍存在' : '  ✅ 无乱码');

if (mojiNet > 0) {
  console.log('  ⚠️ 发现 em-dash 二次编码乱码 —— primary 捕获下 em-dash 被破坏，需修');
} else if (emNet < emSel) {
  console.log('  ⚠️ netText em-dash 少于 selText —— primary 下可能有字符丢失');
} else if (emSel > 0) {
  console.log('  ✅ net/sel em-dash 数量一致 —— primary 捕获未破坏 em-dash');
}
