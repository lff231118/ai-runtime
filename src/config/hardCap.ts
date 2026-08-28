import { SettingsStore } from './settings.js';

/**
 * 响应硬上限（毫秒）的**单一解析点**。
 *
 * 优先级：`env AIRUNTIME_HARD_CAP_MS` > `data/settings.json hardCapMs` > 默认 120000。
 *
 * 设计动机（见 decisions-log §11）：
 * - env 在「双击 exe → Core 子进程(spawn)」这条链上失稳——Windows UAC 提权会创建新令牌，
 *   不继承父进程的 User 级环境变量（已实测：设了 User 注册表 env + .bat set 均未透传到 Core）。
 * - `settings.json` 与 exe 同处 `app/data/`，Core 进程直接读文件，**完全绕开 env 继承链**，
 *   是更可靠的测试开关通道。
 * - 保留 env 作为快速覆盖（开发机 CLI 直接跑时方便），但不依赖它。
 *
 * 注意：本函数被模块级常量在加载期调用（同步读文件），SettingsStore.load 同步、且无副作用，
 * 可安全在模块初始化时调用。
 */
const DEFAULT_HARD_CAP_MS = 120_000;

export function resolveHardCapMs(): number {
  // ① env 优先（快速覆盖，CLI/调试方便）
  const envRaw = process.env.AIRUNTIME_HARD_CAP_MS;
  const envMs = envRaw !== undefined ? Number(envRaw) : NaN;
  if (Number.isFinite(envMs) && envMs > 0) return envMs;

  // ② settings.json（稳健来源，绕开 env 透传不可靠）
  try {
    const sMs = new SettingsStore().hardCapMs;
    if (typeof sMs === 'number' && sMs > 0) return sMs;
  } catch {
    /* settings 读失败就用默认 */
  }

  // ③ 默认
  return DEFAULT_HARD_CAP_MS;
}

export const DEFAULT_HARD_CAP_MS_EXPORT = DEFAULT_HARD_CAP_MS;
