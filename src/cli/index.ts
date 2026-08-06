#!/usr/bin/env node
import { Command } from 'commander';
import { RuntimeCore } from '../core/RuntimeCore.js';
import { RuntimeHttpServer, DEFAULT_PORT } from '../server/RuntimeHttpServer.js';
import { ChatGptAdapter } from '../providers/chatgpt.js';
import { ClaudeAdapter } from '../providers/claude.js';
import { GeminiAdapter } from '../providers/gemini.js';
import { DeepSeekAdapter } from '../providers/deepseek.js';
import { QwenAdapter } from '../providers/qwen.js';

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
}

program
  .command('run')
  .description('对指定 Provider 执行一次 Prompt，返回 Markdown')
  .requiredOption('--provider <provider>', 'provider 名称，如 chatgpt / claude / gemini / deepseek / qwen')
  .requiredOption('--prompt <prompt>', 'prompt 文本')
  .option('--headed', '以可见浏览器运行（调试用，headed 模式）')
  .option('--login-timeout <ms>', '首次登录最长等待毫秒数（默认 600000，即 10 分钟）')
  .option('--debug', '登录/调试时打印页面 URL、输入框候选可见性、控制台与请求错误')
  .action(async (opts) => {
    // 透传给适配器/提取器：打印执行链路每一步（就绪、写入、发送校验、容器出现、提取路径）
    if (opts.debug) process.env.AIRUNTIME_DEBUG = '1';

    const runtime = new RuntimeCore();
    registerProviders(runtime);

    await runtime.start({ headless: !opts.headed, stealth: true });
    try {
      const markdown = await runtime.run(opts.provider, opts.prompt, {
        loginTimeoutMs: opts.loginTimeout ? Number(opts.loginTimeout) : undefined,
        debug: !!opts.debug,
      });
      process.stdout.write('\n===== MARKDOWN =====\n\n');
      process.stdout.write(markdown + '\n');
    } finally {
      await runtime.stop();
    }
  });

program
  .command('login')
  .description('首次登录指定 Provider，保存 storageState 到 data/sessions/{provider}.json')
  .requiredOption('--provider <provider>', 'provider 名称，如 chatgpt / claude / gemini / deepseek / qwen')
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

program.parseAsync(process.argv).catch((err) => {
  console.error('[airuntime] error:', err);
  process.exit(1);
});
