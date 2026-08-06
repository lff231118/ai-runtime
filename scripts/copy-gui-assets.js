// P5 Step 1 — 复制 GUI 静态资源到 dist/gui（tsc 只编译 .ts，不搬运 .html）。
// 由 `npm run preelectron` 调用，使 `npm run electron` 单一入口自包含。
const fs = require('node:fs');
const path = require('node:path');

const src = path.resolve(__dirname, '..', 'src', 'gui');
const dest = path.resolve(__dirname, '..', 'dist', 'gui');

fs.mkdirSync(dest, { recursive: true });
const html = path.join(src, 'index.html');
if (fs.existsSync(html)) {
  fs.copyFileSync(html, path.join(dest, 'index.html'));
  console.log('[copy-gui-assets] index.html → dist/gui/index.html');
} else {
  console.warn('[copy-gui-assets] 未找到 src/gui/index.html，跳过');
}
