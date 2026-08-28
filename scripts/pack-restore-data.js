// pack-restore-data.js
// pack 后把备份的运行时 data/ 选择性合并回新 win-unpacked：
//   1) 恢复 data/sessions/（登录态必须保留，用户痛点）；
//   2) 恢复 data/settings.json，但**强制剥离 hardCapMs**（红线：测试阈值绝不可带入重建产物，
//      ——即便上游忘了清，重建也会自动丢掉 hardCapMs，杜绝低阈值配置通过 settings.json 通道潜入生产 exe）。
// 其他运行时文件（debug/ 等）不恢复，由应用自行重建。
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, 'release/win-unpacked/resources/app/data');
const BAK = path.join(ROOT, 'release/.data-bak');

function copyDirIfExists(src, dest) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDirIfExists(s, d);
    else if (!fs.existsSync(d)) fs.copyFileSync(s, d);
  }
  return true;
}

if (!fs.existsSync(BAK)) {
  console.log('[pack-restore] 无备份，跳过');
  process.exit(0);
}

// 1) 登录态
if (copyDirIfExists(path.join(BAK, 'sessions'), path.join(DATA_DIR, 'sessions'))) {
  console.log('[pack-restore] 已恢复 data/sessions/（登录态保留）');
}

// 2) 设置：恢复但剥离 hardCapMs
const bakSettings = path.join(BAK, 'settings.json');
if (fs.existsSync(bakSettings)) {
  const data = JSON.parse(fs.readFileSync(bakSettings, 'utf8'));
  if ('hardCapMs' in data) {
    delete data.hardCapMs;
    console.log('[pack-restore] settings.json 已剥离 hardCapMs（测试阈值不带入重建产物）');
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'settings.json'), JSON.stringify(data, null, 2));
  console.log('[pack-restore] 已恢复 data/settings.json（不含 hardCapMs）');
}

fs.rmSync(BAK, { recursive: true, force: true });
