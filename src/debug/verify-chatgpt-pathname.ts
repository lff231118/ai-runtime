/**
 * 离线验证 chatgpt pathname 匹配逻辑（无需 headed）。
 *
 * 背景：生产 ResponseListener 取「时间窗内第一个匹配」的响应体，而 chatgpt 发消息时
 * 先打 /conversation/prepare 再打 /conversation（真实流）。旧正则 /^\/backend-api\/f\/conversation/
 * 同时匹配两者 → 误抓预检响应（空文本）→ netStatus miss。新正则精确匹配主端点、排除子路径。
 *
 * 本脚本用真实抓包里的 candidateUrls 列表，验证：
 *   1) 只有 /backend-api/f/conversation（含可选 query）被匹配；
 *   2) /prepare、/init 等子路径一律不匹配；
 *   3) 带 query 的主端点仍匹配（鲁棒性）。
 */
import { CHATGPT_PROTOCOL } from '../network/protocols.js';

// 来自真实抓包 data/protocol-probe/chatgpt-raw-dump.txt 的 candidateUrls（去 host）
const candidatePaths = [
  '/backend-api/sentinel/chat-requirements/prepare',
  '/backend-api/aip/connectors/list_accessible',
  '/backend-api/accounts/backfill_workspace_owner_domains',
  '/backend-api/conversation/init',
  '/backend-api/sentinel/chat-requirements/finalize',
  '/ces/v1/t',
  '/ces/v1/p',
  '/ces/v1/i',
  '/backend-api/f/conversation/prepare',
  '/backend-api/sentinel/ping',
  '/backend-api/f/conversation', // ← 唯一应匹配的
  '/backend-api/sentinel/req',
];

// 额外的鲁棒性用例
const extraCases: Array<{ path: string; want: boolean }> = [
  { path: '/backend-api/f/conversation', want: true },
  { path: '/backend-api/f/conversation?foo=bar', want: true },
  { path: '/backend-api/f/conversation/prepare', want: false },
  { path: '/backend-api/f/conversation/init', want: false },
  { path: '/backend-api/f/conversation/prepare/x', want: false },
];

const re = CHATGPT_PROTOCOL.pathnamePattern;
let ok = true;

console.log('=== 真实 candidateUrls 匹配判定 ===');
for (const p of candidatePaths) {
  const matched = re.test(p);
  const want = p === '/backend-api/f/conversation';
  const tag = matched === want ? 'OK ' : 'BAD';
  if (matched !== want) ok = false;
  console.log(`[${tag}] ${matched ? 'MATCH ' : 'skip  '} ${p}`);
}

console.log('\n=== 鲁棒性用例 ===');
for (const c of extraCases) {
  const matched = re.test(c.path);
  const tag = matched === c.want ? 'OK ' : 'BAD';
  if (matched !== c.want) ok = false;
  console.log(`[${tag}] want=${c.want ? 'match' : 'skip '} got=${matched ? 'match' : 'skip '} ${c.path}`);
}

console.log(`\n=== ${ok ? 'PATHNAME_OK' : 'PATHNAME_FAIL'} ===`);
process.exit(ok ? 0 : 1);
