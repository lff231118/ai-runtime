/**
 * 本地验证（无需 headed / 登录态）：
 * 把真实抓包 data/protocol-probe/chatgpt-raw-dump.txt 喂给 parseProtocol，
 * 确认修复后的 chatgpt contentExtractor 能拼出完整答案（netStatus 由 miss 变 ok）。
 *
 * 运行（仓库根目录）：
 *   set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
 *   node_modules\.bin\tsx.cmd src\debug\verify-chatgpt-parse.ts
 */
import { readFileSync } from 'node:fs';
import { parseProtocol } from '../network/parsers.js';
import { CHATGPT_PROTOCOL } from '../network/protocols.js';

const DUMP = 'data/protocol-probe/chatgpt-raw-dump.txt';
const body = readFileSync(DUMP, 'utf8');

const result = parseProtocol(CHATGPT_PROTOCOL, body);
console.log('=== complete ===', result.complete);
console.log('=== netText.length ===', result.text.length);
console.log('=== netText ===');
console.log(result.text);

// 关键句对照（从 dump 各片段复原，用于确认不是截断/乱序）
const keyPhrases = ['三千多年建城史', '故宫、天坛、长城', '发挥着重要作用'];
console.log('=== 关键句命中 ===');
for (const p of keyPhrases) {
  console.log(`  ${p.padEnd(12)} -> ${result.text.includes(p) ? 'YES' : 'NO'}`);
}
