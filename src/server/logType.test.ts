import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveLogType } from './logType.js';

// 用真实日志行原文断言（来源见 logType.ts 注释的行号）。改日志文案须同步本文件。

test('[run] 前缀 → call', () => {
  assert.equal(
    deriveLogType('[run] provider=claude prompt_len=18 ok=true elapsed=42311ms', 'log'),
    'call',
  );
});

test('[airuntime] 非登录行 → system', () => {
  assert.equal(deriveLogType('[airuntime] start 常驻服务监听 8787', 'log'), 'system');
});

test('[airuntime] 含「登录」→ login（前缀判断之前拦截，防错归 system）', () => {
  assert.equal(deriveLogType('[airuntime] 登录成功 provider=qwen', 'log'), 'login');
});

test('[diag:] 前缀 → detail', () => {
  assert.equal(deriveLogType('[diag:waitForResponse] matched=1 len=1024', 'log'), 'detail');
});

test('level=error 的 [diag:] 行 → error（关键反例：盖过前缀，不归 detail）', () => {
  assert.equal(deriveLogType('[diag:buffer] 解码异常 retry', 'error'), 'error');
  // 同一行 level=log 时仍归 detail，证明是 level 在起作用而非前缀
  assert.equal(deriveLogType('[diag:buffer] 解码异常 retry', 'log'), 'detail');
});

test('level=error 的登录行 → error（盖过 login 关键词）', () => {
  assert.equal(deriveLogType('[airuntime] 登录失败 凭据过期', 'error'), 'error');
});

test('无前缀行 → other（显式兜底，非 undefined）', () => {
  const t = deriveLogType('随机一行 console 输出', 'log');
  assert.equal(t, 'other');
  assert.notEqual(t, undefined);
});
