/**
 * 日志语义类型推导（集中一处，绑定真实日志前缀来源）。
 *
 * 真实日志前缀来源（已 grep 核实，非占位符）：
 *   - `[run]`      → src/server/RuntimeHttpServer.ts 的 /run 端点起止（约 :211/:219/:231，console.log 级）
 *   - `[airuntime]`→ 系统/控制/登录生命周期（RuntimeHttpServer 的 control/start·stop、settings/restart、
 *                   login；src/core/RuntimeCore.ts 登录流程）—— 登录日志也带此前缀且含「登录」二字
 *   - `[diag:...]` → 网络内部细节（src/network/ResponseListener.ts、src/providers/BaseWebChatAdapter.ts，console.log 级）
 *
 * 优先级（关键，不能随意调换）：
 *   1) `level`=warn/error → 一律 `'error'`（盖过所有前缀，报错永不漏看）
 *   2) 含 `登录`/`login`/`重登`/`刷新登录态` → `'login'`（**必须在 `[airuntime]` 前缀判断之前**，
 *      因为登录日志带 `[airuntime]` 前缀，若先判前缀会错归 system）
 *   3) `[run]`      → `'call'`
 *   4) `[airuntime]`→ `'system'`
 *   5) `[diag:`     → `'detail'`
 *   6) 都不命中     → `'other'`（显式兜底，绝不为 `undefined`）
 *
 * ⚠️ 维护耦合（与改动日志文案同步）：本文件必须配套 `logType.test.ts`，用真实日志行原文断言。
 *   改任何一处日志措辞时，CI/本地跑测试强制同步分类映射，杜绝「改文案、分类静默失效」。
 */
export type LogType = 'login' | 'call' | 'detail' | 'error' | 'system' | 'other';

/** 由日志原始行文本 + 严重级别推导语义类型。 */
export function deriveLogType(line: string, level: 'log' | 'warn' | 'error'): LogType {
  // 1) 报错盖过一切前缀：永不因前缀匹配被吞进别的分类而漏看
  if (level === 'warn' || level === 'error') return 'error';
  // 2) 登录类（带 [airuntime] 前缀，须在前缀判断前拦截）
  if (/登录|login|重登|刷新登录态/.test(line)) return 'login';
  // 3) 调用起止
  if (line.startsWith('[run]')) return 'call';
  // 4) 系统/控制/登录生命周期（非登录行）
  if (line.startsWith('[airuntime]')) return 'system';
  // 5) 网络内部细节
  if (line.startsWith('[diag:')) return 'detail';
  // 6) 显式兜底
  return 'other';
}
