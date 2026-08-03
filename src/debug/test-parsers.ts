/**
 * 网络层 Parser 单元验证（Step 1 验收）。
 *   - gemini：用真实抓包 data/protocol-probe/gemini-answer-raw-0.txt 验证 cumulative 解析
 *             （取全量、不重复、排除尾部会话标题干扰块）
 *   - qwen / claude / chatgpt / deepseek：用合成 SSE 验证 chunkMode / contentGuard / endMarker
 *
 * 运行：npx tsx src/debug/test-parsers.ts
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { PROTOCOLS } from '../network/protocols.js';
import { parseProtocol } from '../network/parsers.js';

let failures = 0;
function check(cond: boolean, msg: string): void {
  if (cond) {
    console.log(`  ✓ ${msg}`);
  } else {
    console.error(`  ✗ FAIL: ${msg}`);
    failures++;
  }
}

// ---------- 1. gemini 真实报文 ----------
console.log('\n[gemini] 真实抓包 gemini-answer-raw-0.txt');
const geminiBody = fs.readFileSync(
  path.resolve('data/protocol-probe/gemini-answer-raw-0.txt'),
  'utf8',
);
const g = parseProtocol(PROTOCOLS.gemini, geminiBody);
console.log(`  text length = ${g.text.length}`);
console.log(`  text head    = ${g.text.slice(0, 24)}`);
check(g.complete, 'complete=true（无 endMarker，靠连接关闭）');
check(g.text.includes('北京是'), '提取到「北京是」');
check(g.text.includes('中华人民共和国'), 'cumulative 取到全量正文（非仅首块「北京是」）');
check(!g.text.includes('历史与现代'), '排除尾部会话标题干扰块「北京：历史与现代的首都」');
// 若误用 delta 拼接，文本会含大量重复「北京是…北京是…」；cumulative 取最长 → 不应重复
const dupCount = (g.text.match(/北京是/g) || []).length;
check(dupCount <= 2, `无严重重复（北京是 出现 ${dupCount} 次，delta 误拼会 >> 2）`);

// ---------- 2. qwen 合成 SSE（思维链过滤） ----------
console.log('\n[qwen] 合成 SSE（phase=thinking_summary 应被过滤）');
const qwenBody = [
  'data: {"choices":[{"delta":{"role":"assistant","phase":"thinking_summary","content":""}}]}',
  'data: {"choices":[{"delta":{"phase":"answer","content":"你好"}}]}',
  'data: {"choices":[{"delta":{"phase":"answer","content":"，我是"}}]}',
  'data: {"choices":[{"delta":{"phase":"answer","content":"千问"}}]}',
  'data: {"choices":[{"delta":{},"status":"finished"}]}',
].join('\n');
const q = parseProtocol(PROTOCOLS.qwen, qwenBody);
check(q.complete, 'complete（命中 "status":"finished"）');
check(q.text === '你好，我是千问', `delta 拼接正确（得「${q.text}」）`);

// ---------- 3. claude 合成 SSE（thinking_delta 过滤） ----------
console.log('\n[claude] 合成 SSE（thinking_delta 应被过滤）');
const claudeBody = [
  'event: content_block_delta',
  'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"let me think"}}',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":" world"}}',
  'event: message_stop',
  'data: {"type":"message_stop"}',
].join('\n');
const c = parseProtocol(PROTOCOLS.claude, claudeBody);
check(c.complete, 'complete（命中 message_stop）');
check(c.text === 'Hello world', `text_delta 拼接正确（得「${c.text}」），thinking 已排除`);

// ---------- 4. chatgpt 合成 SSE（v.message.content.parts） ----------
console.log('\n[chatgpt] 合成 SSE（v.message.content.parts 数组 join）');
const chatgptBody = [
  'data: {"p":"x","o":"add","v":{"message":{"content":{"parts":["Hel"]}}}}',
  'data: {"p":"x","o":"add","v":{"message":{"content":{"parts":["lo "]}}}}',
  'data: {"p":"x","o":"add","v":{"message":{"content":{"parts":["world"]}}}}',
  'data: [DONE]',
].join('\n');
const cg = parseProtocol(PROTOCOLS.chatgpt, chatgptBody);
check(cg.complete, 'complete（命中 [DONE]）');
check(cg.text === 'Hello world', `parts 数组 delta 拼接正确（得「${cg.text}」）`);

// ---------- 5. deepseek 合成 SSE（{v:...} APPEND + event: close） ----------
console.log('\n[deepseek] 合成 SSE（contentFieldPath=v，endMarker=event: close）');
const dsBody = [
  'data: {"v":"Deep"}',
  'data: {"v":"seek"}',
  'event: close',
].join('\n');
const ds = parseProtocol(PROTOCOLS.deepseek, dsBody);
check(ds.complete, 'complete（body 级正则命中 event: close）');
check(ds.text === 'Deepseek', `v 字段 delta 拼接正确（得「${ds.text}」）`);

console.log(`\n===== 结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`} =====`);
process.exit(failures === 0 ? 0 : 1);
