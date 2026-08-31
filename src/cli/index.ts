#!/usr/bin/env node
import { Command } from 'commander';
import { RuntimeCore } from '../core/RuntimeCore.js';
import { RuntimeHttpServer, DEFAULT_PORT } from '../server/RuntimeHttpServer.js';
import { resolveHardCapMs } from '../config/hardCap.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';
import { ClaudeAdapter } from '../providers/claude.js';
import { GeminiAdapter } from '../providers/gemini.js';
import { DeepSeekAdapter } from '../providers/deepseek.js';
import { QwenAdapter } from '../providers/qwen.js';
import { QianwenAdapter } from '../providers/qianwen.js';
import { YuanbaoAdapter } from '../providers/yuanbao.js';

const program = new Command();

program
  .name('airuntime')
  .description('AI Runtime v2.0 — Browser Runtime CLI（把 AI Web 变成可执行节点）')
  .version('1.0.0');

/** 注册所有已验证可用的 Provider 适配器 */
function registerProviders(runtime: RuntimeCore): void {
  runtime.register(new ChatGptAdapter());
  runtime.register(new ClaudeAdapter());
  runtime.register(new GeminiAdapter());
  runtime.register(new DeepSeekAdapter());
  runtime.register(new QwenAdapter());
  runtime.register(new QianwenAdapter()); // 国内版 www.qianwen.com（与 qwen 国际版并存）
  runtime.register(new YuanbaoAdapter()); // 腾讯元宝 yuanbao.tencent.com
}

program
  .command('run')
  .description('对指定 Provider 执行一次 Prompt，返回 Markdown（优先打常驻 HTTP 服务，连不上降级本地冷启动）')
  .requiredOption('--provider <provider>', 'provider 名称，如 chatgpt / claude / gemini / deepseek / qwen / qianwen / yuanbao')
  .requiredOption('--prompt <prompt>', 'prompt 文本')
  .option('--headed', '以可见浏览器运行（仅降级本地冷启动路径生效；常驻服务路径下 browser 由 serve 决定）')
  .option('--port <port>', '常驻 HTTP 服务端口（默认 8787，可被 AIRUNTIME_HTTP_PORT 覆盖）')
  .option('--login-timeout <ms>', '首次登录最长等待毫秒数（默认 600000，即 10 分钟）')
  .option('--debug', '登录/调试时打印页面 URL、输入框候选可见性、控制台与请求错误')
  .action(async (opts) => {
    if (opts.debug) process.env.AIRUNTIME_DEBUG = '1';

    const port = resolvePort(opts.port);
    const name = opts.provider;
    const prompt = opts.prompt;
    const extra = {
      loginTimeoutMs: opts.loginTimeout ? Number(opts.loginTimeout) : undefined,
      debug: !!opts.debug,
    };

    // 优先连常驻 HTTP 服务：复用已启动的 browser，免去每次冷启动（P6 内核复用验证场景）
    const serverMarkdown = await runViaServer(port, name, prompt, extra);
    if (serverMarkdown !== null) {
      console.log('[airuntime] 命中常驻服务，复用已启动的 browser（无冷启动）');
      printMarkdown(serverMarkdown);
      return;
    }

    // 降级：本地冷启动（与改动前行为一致，不依赖常驻服务）
    console.log('[airuntime] 常驻服务不可用，降级本地冷启动');
    const runtime = new RuntimeCore();
    registerProviders(runtime);
    await runtime.start({ headless: !opts.headed, stealth: true });
    try {
      const { markdown } = await runtime.run(name, prompt, extra);
      printMarkdown(markdown);
    } finally {
      await runtime.stop();
    }
  });

program
  .command('login')
  .description('首次登录指定 Provider，保存 storageState 到 data/sessions/{provider}.json')
  .requiredOption('--provider <provider>', 'provider 名称，如 chatgpt / claude / gemini / deepseek / qwen / qianwen / yuanbao')
  .option('--login-timeout <ms>', '登录最长等待毫秒数（默认 600000，即 10 分钟）')
  .option('--debug', '打印页面 URL、输入框候选可见性、控制台与请求错误')
  .action(async (opts) => {
    // 关键：不设这个环境变量，适配器里的 dbg() 全部静默，
    // 导航重试失败等信息完全看不到（表现为「窗口一闪而过，终端什么都没说」）。
    if (opts.debug) process.env.AIRUNTIME_DEBUG = '1';

    const runtime = new RuntimeCore();
    registerProviders(runtime);
    await runtime.login(opts.provider, {
      timeoutMs: opts.loginTimeout ? Number(opts.loginTimeout) : undefined,
      debug: !!opts.debug,
    });
  });

program
  .command('serve')
  .description('启动常驻 HTTP 服务（P6），暴露 REST+SSE 端点供 GUI/CLI 调用')
  .option('--port <port>', 'HTTP 监听端口（默认 8787，可被 AIRUNTIME_HTTP_PORT 覆盖）')
  .action(async (opts) => {
    // 诊断（2026-08-27）：Core 侧 env + 最终解析出的硬上限。配合 GUI 侧 [diagnose] 落盘日志对比，
    // 定位 env 透传链哪一段丢（见 docs/decisions-log.md §11）。落到 core-stdio.log。
    console.log(
      `[diagnose] core.env.AIRUNTIME_HARD_CAP_MS=${process.env.AIRUNTIME_HARD_CAP_MS ?? '(unset)'} ` +
        `| resolved hardCapMs=${resolveHardCapMs()} @ ${new Date().toISOString()}`,
    );
    // P0 韧性兜底（2026-08-25 实测）：Core 作为常驻 HTTP 服务，任何未被业务捕获的异常
    // （如浏览器事件回调里的偶发错误、已关闭 page 的延迟响应）绝不允许崩进程——
    // 否则 8787 服务随 Core 一起死，违反「exe 在跑 = 服务在跑」。注册全局兜底：记录并继续，
    // 不让单个 provider 的偶发错误拖垮共享服务。仅作用于 serve（常驻）模式，不影响短命的 run/login。
    process.on('uncaughtException', (err) => {
      console.error('[airuntime][SAFETY] uncaughtException（已兜住，服务继续）:', err?.stack || String(err));
    });
    process.on('unhandledRejection', (reason) => {
      console.error('[airuntime][SAFETY] unhandledRejection（已兜住，服务继续）:', String(reason));
    });
    const port =
      opts.port !== undefined
        ? Number(opts.port)
        : process.env.AIRUNTIME_HTTP_PORT
          ? Number(process.env.AIRUNTIME_HTTP_PORT)
          : DEFAULT_PORT;
    const runtime = new RuntimeCore();
    registerProviders(runtime);
    const server = new RuntimeHttpServer(runtime, port);
    await server.listen();
    const shutdown = async () => {
      console.log('\n[airuntime] 正在关闭 HTTP 服务...');
      await server.close();
      await runtime.stop();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
  });

/** 解析常驻服务端口：CLI --port > 环境变量 AIRUNTIME_HTTP_PORT > 默认 8787（与 serve 一致） */
function resolvePort(optsPort?: string): number {
  if (optsPort !== undefined) return Number(optsPort);
  if (process.env.AIRUNTIME_HTTP_PORT) return Number(process.env.AIRUNTIME_HTTP_PORT);
  return DEFAULT_PORT;
}

/**
 * 优先打常驻 HTTP 服务提供商的 /run 端点。
 * - 返回 string：命中常驻服务，拿到 markdown。
 * - 返回 null：应降级本地冷启动（连接失败 / 非 2xx / 响应格式异常）。不抛异常，调用方据此决定降级。
 */
async function runViaServer(
  port: number,
  name: string,
  prompt: string,
  extra: { loginTimeoutMs?: number; debug: boolean },
): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/api/providers/${encodeURIComponent(name)}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, loginTimeoutMs: extra.loginTimeoutMs, debug: extra.debug }),
    });
  } catch {
    return null; // 服务没起 / 连接被拒 → 降级
  }
  if (!res.ok) {
    if (res.status !== 404) {
      console.warn(`[airuntime] 常驻服务返回 ${res.status}，降级本地冷启动`);
    }
    return null;
  }
  const data = (await res.json()) as {
    ok?: boolean;
    code?: string;
    message?: string;
    markdown?: string;
  };
  if (data.ok === false) {
    console.warn(
      `[airuntime] 常驻服务返回错误 code=${data.code ?? '?'}：${data.message ?? ''}，降级本地冷启动`,
    );
    return null;
  }
  if (typeof data.markdown !== 'string') {
    console.warn('[airuntime] 常驻服务响应缺少 markdown 字段，降级本地冷启动');
    return null;
  }
  return data.markdown;
}

function printMarkdown(markdown: string): void {
  process.stdout.write('\n===== MARKDOWN =====\n\n');
  process.stdout.write(markdown + '\n');
}

program.parseAsync(process.argv).catch((err) => {
  console.error('[airuntime] error:', err);
  process.exit(1);
});
