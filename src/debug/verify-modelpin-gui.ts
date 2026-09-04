/**
 * verify-modelpin-gui.ts — #161 / Task #177 真机验证 harness
 *
 * 通过 HTTP API（PUT /api/settings）复现 GUI 保存动作，验证 modelPin 三条关键路径的端到端行为。
 * 这与 renderer.ts 的 saveSettings 实际发出的请求是同一段代码路径：
 *   applySettings → adapter.config.modelPin → 每次 sendPrompt 调 pinModel → pinModelTrace 落 data/debug/model-pin.log
 *
 * 前置条件：
 *   1. airuntime 常驻服务已以 AIRUNTIME_DEBUG=1 启动（pinModelTrace 仅在 debug=1 落盘，否则永远空）。
 *   2. 目标 provider 的 storageState 已就位（真机 5 家 session 文件）。
 *   3. 在仓库根目录运行本脚本，使本 harness 与 airuntime 共享 data/debug/model-pin.log 路径。
 *
 * 子命令：
 *   status                                  GET /api/settings，打印当前 modelPin 生效值 + source
 *   set   --provider P --mode M [--model X] PUT modelPin:{P:{optionText:M, model?:X}}（= GUI 选模式）
 *   none  --provider P                      PUT modelPin:{P:null}（= GUI 选「不钉」）
 *   run   --provider P [--prompt T]         POST /run，再把本次新增的 model-pin.log 行原样写入
 *                                           data/debug/verify-modelpin-<P>-<ts>.log（含前后 settings 快照），不摘录
 *   verify-set   --provider P --mode M [--model X] [--prompt T]  = set + run（路径①一步到位）
 *   verify-none  --provider P [--prompt T]                       = none + run（路径②一步到位）
 *   start        [--visible]                                     单独启动浏览器（run 前会自动调，一般不用）
 *   --visible：所有含 run 的命令都支持；传 {offscreen:false} 让窗口真正可见（默认 offscreen 屏幕外）
 *
 * 路径映射（#177）：
 *   ① 元宝选「深度思考」：verify-set --provider yuanbao --mode 深度思考（= set+run 一步）
 *      → 期望 trace 含「切换结果=成功 当前=深度思考」
 *   ② 选「不钉」零副作用：verify-none --provider yuanbao（= none+run 一步）
 *      → 期望 trace 含「modelPin 未配置 → 跳过」（对照 §22 守卫 trace）
 *   ③ 千问选「不钉」→ 重启进程 → 回落出厂快速：none --provider qianwen → （Silver 重启 airuntime 进程）
 *      → run --provider qianwen → 期望 trace 含「切换结果=成功 当前=快速」（非守卫跳过，非清零）
 *      注：路径③的「重启」必须是整个 airuntime 进程重启（register() 里的 boot 回灌只在进程启动跑一次），
 *          不是 control/stop+start（那只重启浏览器、不重注册适配器）。
 *
 * 运行：tsx src/debug/verify-modelpin-gui.ts <cmd> [...]
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

const BASE = process.env.AIRUNTIME_URL ?? 'http://127.0.0.1:8787';
const ROOT = process.cwd();
const PIN_LOG = path.join(ROOT, 'data', 'debug', 'model-pin.log');
const DEBUG_DIR = path.join(ROOT, 'data', 'debug');
const DEFAULT_PROMPT = '请只用一句话回复：ok';

// 绕过 lib 配置差异：Node 22 全局 fetch 在部分 tsconfig 下无类型，这里统一走 any 取得。
const fetchImpl: any = (globalThis as any).fetch;

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      out[key] = val;
    }
  }
  return out;
}

async function api(method: string, p: string, body?: unknown): Promise<any> {
  const res = await fetchImpl(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * 取 model-pin.log 当前字节大小（文件不存在返回 0）。
 *
 * 2026-09-04 评审改：原本用 `split('\n').length` 计数、再 `before = count - 1` 补偿，
 * 这隐含依赖「文件末尾总是有 \n」这个不变量——而该不变量没有机制保证
 * （pinModelTrace 目前每次 append 都以 \n 结尾所以碰巧成立；一旦不成立，
 * `-1` 就少减 1，会把一条**旧行**算进本次新增）。
 * 改字节偏移切片可彻底消除对该不变量的依赖。
 */
function pinLogSize(): number {
  try {
    return fs.statSync(PIN_LOG).size;
  } catch {
    return 0;
  }
}

async function cmdStatus(): Promise<void> {
  const s = await api('GET', '/api/settings');
  if (!s || typeof s !== 'object') {
    console.log('[verify] 无法读取 /api/settings（airuntime 是否已以 AIRUNTIME_DEBUG=1 运行？）');
    return;
  }
  console.log('[verify] 当前 modelPin 生效情况：');
  const mp = (s as any).modelPin ?? {};
  for (const [name, info] of Object.entries(mp)) {
    const v = (info as any).value;
    const src = (info as any).source;
    const pinned = v ? `${v.optionText}${v.model ? '/' + v.model : ''}` : '（不钉/未配置）';
    console.log(`  - ${name}: ${pinned}  [source=${src}]`);
  }
}

async function cmdSet(args: Record<string, string>): Promise<void> {
  const provider = args['provider'];
  const mode = args['mode'];
  if (!provider || !mode) {
    console.log('[verify] set 需要 --provider 和 --mode');
    return;
  }
  const pin: any = { optionText: mode };
  if (args['model']) pin.model = args['model'];
  const r = await api('PUT', '/api/settings', { modelPin: { [provider]: pin } });
  console.log(`[verify] set ${provider} -> ${JSON.stringify(pin)} : ${JSON.stringify(r)}`);
}

async function cmdNone(args: Record<string, string>): Promise<void> {
  const provider = args['provider'];
  if (!provider) {
    console.log('[verify] none 需要 --provider');
    return;
  }
  const r = await api('PUT', '/api/settings', { modelPin: { [provider]: null } });
  console.log(`[verify] none ${provider}（不钉，删 key 回落出厂默认）: ${JSON.stringify(r)}`);
}

/**
 * 确保常驻浏览器已启动。
 *
 * 关键（2026-09-04 实测踩坑）：`serve` 动作只 server.listen()，从不调 runtime.start()，
 * 浏览器不会自动起来；此时 /run 会在 1ms 内直接返回 BROWSER_NOT_STARTED，
 * pinModel 根本不执行 → model-pin.log 零新增 → 验证「跑成功但拿到 0 条数据」（静默假成功）。
 *
 * control/start 内部是 core.start({headless:false, offscreen})，且带单实例守卫
 * （浏览器已在跑则跳过重复 launch），故每次 run 前调用安全且幂等。
 *
 * --visible → 传 {offscreen:false} 让窗口真正可见（调试/人工观察用）；
 * 默认 offscreen=true（仍是 headed，仅屏幕外，匹配 Agent 后台调用的默认）。
 */
async function ensureBrowser(args: Record<string, string>): Promise<void> {
  const visible = args['visible'] === 'true' || args['visible'] === '1';
  const r = await api('POST', '/api/control/start', { offscreen: !visible });
  console.log(`[verify] 浏览器就绪：${JSON.stringify(r)}（visible=${visible}）`);
}

async function cmdRun(args: Record<string, string>): Promise<void> {
  const provider = args['provider'];
  if (!provider) {
    console.log('[verify] run 需要 --provider');
    return;
  }
  const prompt = args['prompt'] ?? DEFAULT_PROMPT;

  // 必须先起浏览器，否则 /run 直接 BROWSER_NOT_STARTED、一条 trace 都拿不到
  await ensureBrowser(args);

  // 运行前快照：settings + model-pin.log 字节偏移（用于切片本次新增 trace）
  const beforeSettings = await api('GET', '/api/settings');
  const beforeSize = pinLogSize();

  console.log(`[verify] run ${provider} 开始（prompt="${prompt}"）...`);
  let runResult: any;
  try {
    runResult = await api('POST', `/api/providers/${encodeURIComponent(provider)}/run`, {
      prompt,
      debug: true,
    });
  } catch (e) {
    runResult = { __error: String(e) };
  }

  // 按字节偏移切片本次新增的 model-pin.log 内容：
  //  - 不依赖「末尾必有 \n」的不变量（旧实现的 -1 补偿依赖它，见 pinLogSize 注释）；
  //  - 共享日志若被并发写入，后果是「多拿新数据」而非「少拿 / 混入旧数据」。
  // 末尾换行先剥掉再 split，避免多出一个空串——旧实现会因此打印「行数=1」而实际是 0 条，
  // 正是 2026-09-04 首跑那条极具误导性的「跑成功但零数据」。
  const freshRaw = (() => {
    try {
      return fs.readFileSync(PIN_LOG).subarray(beforeSize).toString('utf8');
    } catch {
      return '';
    }
  })();
  const fresh = freshRaw.length === 0 ? [] : freshRaw.replace(/\n$/, '').split('\n');

  const afterSettings = await api('GET', '/api/settings');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(DEBUG_DIR, `verify-modelpin-${provider}-${ts}.log`);
  fs.mkdirSync(DEBUG_DIR, { recursive: true });
  const dump = [
    `provider=${provider}`,
    `prompt=${prompt}`,
    `ts=${ts}`,
    '',
    '=== /run 返回 ===',
    JSON.stringify(runResult, null, 2),
    '',
    '=== settings 快照(运行前) ===',
    JSON.stringify(beforeSettings?.modelPin ?? null, null, 2),
    '',
    '=== settings 快照(运行后) ===',
    JSON.stringify(afterSettings?.modelPin ?? null, null, 2),
    '',
    `=== model-pin.log 本次新增行（beforeSize=${beforeSize} 字节，切片 ${fresh.length} 行，原始不摘录）===`,
    ...fresh,
  ].join('\n');
  fs.writeFileSync(outFile, dump + '\n', 'utf8');
  console.log(`[verify] run 完成，原始 trace 已写入：${outFile}`);
  console.log(`[verify] 本次新增 model-pin.log 行数=${fresh.length}`);
  for (const l of fresh) console.log(`  | ${l}`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (cmd) {
    case 'status':
      await cmdStatus();
      break;
    case 'set':
      await cmdSet(args);
      break;
    case 'none':
      await cmdNone(args);
      break;
    case 'run':
      await cmdRun(args);
      break;
    case 'start':
      await ensureBrowser(args);
      break;
    case 'verify-set':
      await cmdSet(args);
      await cmdRun(args);
      break;
    case 'verify-none':
      await cmdNone(args);
      await cmdRun(args);
      break;
    default:
      console.log('用法: tsx src/debug/verify-modelpin-gui.ts <status|set|none|run|start|verify-set|verify-none> [--provider P] [--mode M] [--model X] [--prompt T] [--visible]');
  }
}

void main();
