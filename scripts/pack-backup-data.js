// pack-backup-data.js
// pack 前备份运行时 data/（含登录态 data/sessions + 设置 data/settings.json），
// 避免 electron-builder --dir 清空 release/win-unpacked 时把登录态冲掉（用户每次重建都要重登）。
// 配合 package.json 的 pack 脚本：pack-backup && electron-builder --dir && pack-restore
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, 'release/win-unpacked/resources/app/data');
const BAK = path.join(ROOT, 'release/.data-bak');

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

if (!fs.existsSync(DATA_DIR)) {
  console.log('[pack-backup] 无 data/ 目录，跳过备份（首次构建）');
  process.exit(0);
}
fs.rmSync(BAK, { recursive: true, force: true });
copyDir(DATA_DIR, BAK);
console.log(`[pack-backup] 已备份 data/ → ${BAK}（含 sessions + settings）`);
