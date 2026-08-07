// P5 Step 1 — 复制 GUI 静态资源到 dist/gui（tsc 只编译 .ts，不搬运 .html）。
// 由 `npm run preelectron` 调用，使 `npm run electron` 单一入口自包含。
// 仓库 type:module → 本脚本按 ESM 加载，须用 import + ESM __dirname polyfill。
//
// 注意：renderer.js / preload.js 是 tsc 编译产物（已在 dist/gui/），无需搬运；
// 这里只复制源码里的静态模板 index.html。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const src = path.resolve(__dirname, '..', 'src', 'gui');
const dest = path.resolve(__dirname, '..', 'dist', 'gui');

fs.mkdirSync(dest, { recursive: true });
const from = path.join(src, 'index.html');
if (fs.existsSync(from)) {
  fs.copyFileSync(from, path.join(dest, 'index.html'));
  console.log('[copy-gui-assets] index.html → dist/gui/index.html');
} else {
  console.warn('[copy-gui-assets] 未找到 src/gui/index.html，跳过');
}
