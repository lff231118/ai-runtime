import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../data');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');

export type CaptureMode = 'off' | 'shadow' | 'primary';

/**
 * 设置持久化层（Step 5，薄包装）：读写 `data/settings.json`。
 *
 * 设计边界（见 docs/p5-step5-settings-plan.md §4.1 / §8.1）：
 * - 仅做读写，不含任何 Core 内核逻辑；优先级 `CLI > settings.json > env` 的"CLI"由调用方
 *   （core.start 等）在合并 opts 时体现，本类只负责 settings.json 这一层。
 * - `data/settings.json` 已被 `.gitignore` 的 `data/*.json` 覆盖（含代理地址属运行时配置，绝不存凭据）。
 * - `proxyPending`：用户改了 proxy 但还没重启 browser 的标记（重启路径清除），随文件持久化以便 GUI 重载可见。
 * - 写文件走 node `fs.writeFileSync`（open/write 非 rename），绕开沙箱 safe-delete/rename 拦截（R6）。
 */
export interface SettingsData {
  proxy?: string;
  proxyBypass?: string;
  captureMode?: Record<string, CaptureMode>;
  debug?: boolean;
  proxyPending?: boolean;
  /**
   * 响应硬上限（毫秒）。仅测试/诊断用，生产绝不设置（回落默认 120000）。
   * 作为环境变量 AIRUNTIME_HARD_CAP_MS 之外的稳健来源——env 在「双击 exe → Core 子进程」
   * 的 UAC 提权链上可能不继承（UAC 创建的新令牌不继承父进程 User 级 env），
   * 而本配置与 exe 同处 app/data/ 文件系统，完全绕开 env 继承链（见 decisions-log §11）。
   */
  hardCapMs?: number;
}

/** PUT /api/settings 的入参 patch（各项可选；传 null 表示清空） */
export interface SettingsPatch {
  proxy?: string | null;
  proxyBypass?: string | null;
  captureMode?: Record<string, CaptureMode>;
  debug?: boolean;
}

export interface SettingsItem {
  value: string | boolean | null;
  source?: 'cli' | 'settings.json' | 'env' | 'config';
  requiresRestart?: boolean;
}

/** GET /api/settings 的响应结构（每项带 source provenance + requiresRestart，见 plan §4.2） */
export interface SettingsResponse {
  proxy: SettingsItem;
  proxyBypass: SettingsItem;
  captureMode: Record<string, { value: string; source: string }>;
  debug: SettingsItem;
  pendingRestart: { proxy: boolean };
}

export class SettingsStore {
  private data: SettingsData = {};

  constructor() {
    this.load();
  }

  /** 启动时从磁盘读取（文件不存在则用空对象，不报错） */
  load(): void {
    try {
      if (fs.existsSync(SETTINGS_PATH)) {
        const raw = fs.readFileSync(SETTINGS_PATH, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<SettingsData>;
        this.data = {
          proxy: typeof parsed.proxy === 'string' ? parsed.proxy : undefined,
          proxyBypass: typeof parsed.proxyBypass === 'string' ? parsed.proxyBypass : undefined,
          captureMode:
            parsed.captureMode && typeof parsed.captureMode === 'object' ? parsed.captureMode : {},
          debug: typeof parsed.debug === 'boolean' ? parsed.debug : undefined,
          proxyPending: parsed.proxyPending === true,
          hardCapMs: typeof parsed.hardCapMs === 'number' ? parsed.hardCapMs : undefined,
        };
      } else {
        this.data = {};
      }
    } catch (e) {
      console.warn(
        `[airuntime] settings.json 读取失败，使用默认空配置：${String(e).split('\n')[0]}`,
      );
      this.data = {};
    }
  }

  private persist(): void {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    // 走 writeFileSync（非 rename）绕开沙箱 safe-delete 拦截（R6）；proxy 不在此校验合法性，交给 launch。
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(this.data, null, 2), 'utf-8');
  }

  // ---- 读取 ----
  get proxy(): string | undefined {
    return this.data.proxy;
  }
  get proxyBypass(): string | undefined {
    return this.data.proxyBypass;
  }
  get debug(): boolean | undefined {
    return this.data.debug;
  }
  get proxyPending(): boolean {
    return this.data.proxyPending === true;
  }
  /** 响应硬上限（毫秒）。仅测试/诊断用，生产绝不设置（回落默认 120000）。 */
  get hardCapMs(): number | undefined {
    return this.data.hardCapMs;
  }
  captureModeFor(provider: string): CaptureMode | undefined {
    return this.data.captureMode?.[provider];
  }

  // ---- 写入（带持久化）----
  setProxy(proxy: string | undefined): void {
    this.data.proxy = proxy && proxy.length > 0 ? proxy : undefined;
    this.persist();
  }
  setProxyBypass(bypass: string | undefined): void {
    this.data.proxyBypass = bypass && bypass.length > 0 ? bypass : undefined;
    this.persist();
  }
  setDebug(on: boolean): void {
    this.data.debug = on;
    this.persist();
  }
  setCaptureMode(provider: string, mode: CaptureMode): void {
    if (!this.data.captureMode) this.data.captureMode = {};
    this.data.captureMode[provider] = mode;
    this.persist();
  }
  markProxyPending(): void {
    this.data.proxyPending = true;
    this.persist();
  }
  clearProxyPending(): void {
    if (this.data.proxyPending) {
      this.data.proxyPending = false;
      this.persist();
    }
  }
}
