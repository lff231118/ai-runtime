// P5 Step 1 — 复制 GUI 静态资源到 dist/gui（tsc 只编译 .ts，不搬运 .html）。
// 由 `npm run preelectron` 调用，使 `npm run electron` 单一入口自包含。
// 仓库 type:module → 本脚本按 ESM 加载，须用 import + ESM __dirname polyfill。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const src = path.resolve(__dirname, '..', 'src', 'gui');
const dest = path.resolve(__dirname, '..', 'dist', 'gui');

fs.mkdirSync(dest, { recursive: true });
// tsc 只编译 .ts，须显式搬运 GUI 静态资源（含渲染层脚本，否则 index.html 引用的 ./renderer.js 会 404）。
for (const name of ['index.html', 'renderer.js', 'preload.js']) {
  const from = path.join(src, name);
  if (fs.existsSync(from)) {
    fs.copyFileSync(from, path.join(dest, name));
    console.log(`[copy-gui-assets] ${name} → dist/gui/${name}`);
  } else {
    console.warn(`[copy-gui-assets] 未找到 src/gui/${name}，跳过`);
  }
}
