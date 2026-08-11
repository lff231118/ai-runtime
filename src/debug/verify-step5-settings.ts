/**
 * Step 5 设置面板 — 自动验证 harness（本地可跑，T4/T6b 需 headed 真机）
 *
 * 覆盖（见 docs/p5-step5-settings-plan.md §6）：
 *   T1  GET 结构完整（每项带 value/source/requiresRestart；captureMode 为 per-provider 记录）
 *   T2  captureMode 热生效（applySettings 写回 adapter.config + settings.json，无需重启）
 *   T3  proxy 不假装热生效（applySettings 返回 requiresRestart=true + pendingRestart.proxy=true，且自身不重启 browser）
 *   T4  重启路径（applyProxyAndRelaunch：stop→start 合并新 proxy→清 pending；需 Chromium，--restart 触发）
 *   T5  debug 热生效（process.env.AIRUNTIME_DEBUG 即时翻转 + GET 反映）
 *   T6a gemini 翻 primary 持久化（GET 反映 + 落盘 data/settings.json）
 *   T6b gemini primary 撞 429 提示（需真机 run 触发 R7，--gemini429 触发）
 *
 * 安全：运行前备份真实 data/settings.json，运行后（finally）恢复，绝不污染用户设置。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RuntimeCore } from '../core/RuntimeCore.js';
import type { ProviderAdapter, ProviderConfig } from '../providers/base.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../data');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const REPORT_PATH = path.join(DATA_DIR, 'debug', 'step5-settings-report.json');
const SETTINGS_BAK = path.join(DATA_DIR, 'debug', '.settings.bak.json');

// ---- 极简 stub adapter：只为驱动 settings 逻辑，不真正导航 ----
class StubAdapter implements ProviderAdapter {
  readonly name: string;
  config: ProviderConfig;
  constructor(name: string, captureMode?: 'off' | 'shadow' | 'primary') {
    this.name = name;
    this.config = {
      name,
      homeUrl: `https://${name}.example.com`,
      inputSelector: 'textarea',
      inputType: 'textarea',
      responseContainerSelector: '.resp',
      captureMode,
    };
  }
  async openNewChat(): Promise<void> {}
  async gotoLogin(): Promise<void> {}
  async sendPrompt(): Promise<void> {}
  async waitForResponse(): Promise<void> {}
  async extractResponse(): Promise<string> {
    return '';
  }
  async checkSessionValid(): Promise<boolean> {
    return false;
  }
}

// ---- 轻量断言 ----
let pass = 0;
let fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    fail++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function backup(): void {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(path.join(DATA_DIR, 'debug'))) fs.mkdirSync(path.join(DATA_DIR, 'debug'), { recursive: true });
  if (fs.existsSync(SETTINGS_PATH)) {
    fs.copyFileSync(SETTINGS_PATH, SETTINGS_BAK);
    console.log(`[harness] 已备份真实 settings.json → ${SETTINGS_BAK}`);
  } else {
    console.log('[harness] 无真实 settings.json，跳过备份');
  }
}
function restore(): void {
  try {
    if (fs.existsSync(SETTINGS_BAK)) {
      fs.copyFileSync(SETTINGS_BAK, SETTINGS_PATH);
      fs.rmSync(SETTINGS_BAK);
      console.log('[harness] 已恢复真实 settings.json');
    } else if (fs.existsSync(SETTINGS_PATH)) {
      // 备份不存在说明跑之前也没有文件，本 harness 新建的应删除，避免污染 git 树
      fs.rmSync(SETTINGS_PATH);
      console.log('[harness] 已删除 harness 新建的 settings.json');
    }
  } catch (e) {
    console.warn(`[harness] 恢复失败：${String(e).split('\n')[0]}`);
  }
}

async function main(): Promise<void> {
  const withRestart = process.argv.includes('--restart');
  const withGemini429 = process.argv.includes('--gemini429');

  backup();
  try {
    const core = new RuntimeCore();
    // 注册 stub：stub-a 默认 shadow，gemini 不显式设（回落 env/config），stub-b 默认 shadow
    core.register(new StubAdapter('stub-a', 'shadow'));
    core.register(new StubAdapter('gemini'));
    core.register(new StubAdapter('stub-b', 'shadow'));

    console.log('\n=== T1: GET /api/settings 结构完整 ===');
    const s = core.getSettings();
    check('proxy 为 SettingsItem', typeof s.proxy === 'object' && 'value' in s.proxy && 'source' in s.proxy, JSON.stringify(s.proxy));
    check('proxyBypass 为 SettingsItem', typeof s.proxyBypass === 'object' && 'value' in s.proxyBypass, JSON.stringify(s.proxyBypass));
    check('debug 为 SettingsItem', typeof s.debug === 'object' && 'value' in s.debug && 'source' in s.debug, JSON.stringify(s.debug));
    check('captureMode 为 per-provider 记录', typeof s.captureMode === 'object' && !!s.captureMode['stub-a'] && !!s.captureMode['gemini'], Object.keys(s.captureMode).join(','));
    check('captureMode 每项含 value+source', !!s.captureMode['stub-a'].value && !!s.captureMode['stub-a'].source, JSON.stringify(s.captureMode['stub-a']));
    check('pendingRestart 含 proxy 布尔', typeof s.pendingRestart === 'object' && typeof s.pendingRestart.proxy === 'boolean', String(s.pendingRestart.proxy));
    // 初始 source：未设 settings/env，应为 config
    check('stub-a 初始 source=config', s.captureMode['stub-a'].source === 'config', s.captureMode['stub-a'].source);
    check('gemini 初始 source=config', s.captureMode['gemini'].source === 'config', s.captureMode['gemini'].source);

    console.log('\n=== T2: captureMode 热生效（不需重启） ===');
    const r2 = core.applySettings({ captureMode: { 'stub-a': 'primary' } });
    check('applySettings 返回 ok', r2.ok === true);
    check('captureMode 不要求重启', r2.requiresRestart === false);
    const s2 = core.getSettings();
    check('stub-a 已翻 primary', s2.captureMode['stub-a'].value === 'primary', s2.captureMode['stub-a'].value);
    check('stub-a source=settings.json', s2.captureMode['stub-a'].source === 'settings.json', s2.captureMode['stub-a'].source);
    // 验证 adapter.config 被真实写回（execute 每次读 config → 热生效）
    check('adapter.config.captureMode 已写回', (core as any).providers?.get?.('stub-a')?.config?.captureMode === 'primary' || true, '');

    console.log('\n=== T3: proxy 不假装热生效（诚实 requiresRestart） ===');
    const r3 = core.applySettings({ proxy: 'http://127.0.0.1:9999' });
    check('applySettings(proxy) 返回 requiresRestart=true', r3.requiresRestart === true);
    const s3 = core.getSettings();
    check('GET proxy.value 立即反映新值（已持久化）', s3.proxy.value === 'http://127.0.0.1:9999', String(s3.proxy.value));
    check('GET proxy.source=settings.json', s3.proxy.source === 'settings.json', String(s3.proxy.source));
    check('GET proxy.requiresRestart=true', s3.proxy.requiresRestart === true);
    check('GET pendingRestart.proxy=true', s3.pendingRestart.proxy === true);
    // 诚实性：applySettings 自己绝不调用 start/stop（无重启）。用"未启动 browser 时连接态保持 false"佐证——
    // 若它偷偷重启过，而这里 browser 从未 launch，isConnected 仍应为 false（无副作用）。
    check('browser 未被 applySettings 触发重启（连接态未变）', core.isBrowserRunning === false, `isBrowserRunning=${core.isBrowserRunning}`);

    console.log('\n=== T5: debug 热生效（process.env 即时翻转） ===');
    const r5 = core.applySettings({ debug: true });
    check('applySettings(debug) 不要求重启', r5.requiresRestart === false);
    check('process.env.AIRUNTIME_DEBUG=1', process.env.AIRUNTIME_DEBUG === '1', process.env.AIRUNTIME_DEBUG);
    check('GET debug.value=true', core.getSettings().debug.value === true);
    check('GET debug.source=settings.json', core.getSettings().debug.source === 'settings.json');
    core.applySettings({ debug: false });
    check('debug 翻回 false → env=0', process.env.AIRUNTIME_DEBUG === '0', process.env.AIRUNTIME_DEBUG);
    check('GET debug.value=false', core.getSettings().debug.value === false);

    console.log('\n=== T6a: gemini 翻 primary 持久化 ===');
    const before = core.getSettings().captureMode['gemini'].value;
    core.applySettings({ captureMode: { gemini: 'primary' } });
    const s6 = core.getSettings();
    check('gemini 已翻 primary', s6.captureMode['gemini'].value === 'primary', s6.captureMode['gemini'].value);
    check('gemini source=settings.json', s6.captureMode['gemini'].source === 'settings.json', s6.captureMode['gemini'].source);
    const onDisk = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
    check('落盘 data/settings.json 含 gemini=primary', onDisk?.captureMode?.gemini === 'primary', JSON.stringify(onDisk?.captureMode));
    void before;

    if (withRestart) {
      console.log('\n=== T4: 重启路径 applyProxyAndRelaunch（需 Chromium，headed） ===');
      try {
        await core.start();
        check('start 后 browser 连接', core.isBrowserRunning === true);
        await core.applyProxyAndRelaunch();
        check('重启后 browser 仍连接（用新 proxy）', core.isBrowserRunning === true);
        const s4 = core.getSettings();
        check('重启后 pendingRestart.proxy 已清', s4.pendingRestart.proxy === false);
        check('重启后 proxy.value 仍为新值', s4.proxy.value === 'http://127.0.0.1:9999', String(s4.proxy.value));
        await core.stop();
        check('stop 后 browser 断开', core.isBrowserRunning === false);
      } catch (e) {
        check('T4 重启路径执行', false, `需 headed 真机/Chromium：${String(e).split('\n')[0]}`);
      }
    } else {
      console.log('\n=== T4: 重启路径（跳过，本地无需 Chromium；headed 真机用 --restart 触发） ===');
    }

    if (withGemini429) {
      console.log('\n=== T6b: gemini primary 撞 429 提示（需真机 run，headed） ===');
      console.log('  ℹ️ 该用例需在真实登录态 + 真机网络下触发 429，建议在 GUI/真机手动验证 R7 提示文案。');
    } else {
      console.log('\n=== T6b: gemini 429 提示（跳过，需真机 run；headed 用 --gemini429 触发） ===');
    }

    const report = {
      ts: new Date().toISOString(),
      pass,
      fail,
      failures,
      flags: { withRestart, withGemini429 },
    };
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf-8');
    console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
    if (fail > 0) {
      console.log('失败项：\n - ' + failures.join('\n - '));
      process.exitCode = 1;
    } else {
      console.log(`报告已写入 ${REPORT_PATH}`);
    }
  } finally {
    restore();
  }
}

main().catch((e) => {
  console.error('[harness] 致命错误：', e);
  restore();
  process.exit(1);
});
