// reprobe-modelpin.cjs -- helper for reprobe-yuanbao.bat (CMD).
// Pure node (project runtime), NO PowerShell. Three commands:
//   inject <scenario>  : backup yuanbao.ts, inject modelPin for scenario, record model-pin.log line count
//   restore           : restore yuanbao.ts from backup (guarantees factory default)
//   save   <scenario>  : slice NEW model-pin.log lines (after backup point) -> data/debug/model-pin.<scenario>.log
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const file = path.join(ROOT, 'src', 'providers', 'yuanbao.ts');
const bak = file + '.reprobe.bak';
const beforeFile = path.join(ROOT, 'data', 'debug', '.reprobe.before');
const pinLog = path.join(ROOT, 'data', 'debug', 'model-pin.log');

// scenario -> modelPin literal to inject (raw Chinese, single-quoted TS literal)
// NOTE: pinModel early-returns at BaseWebChatAdapter L367-371 when current model === optionText,
// so optionText MUST differ from the live session's current model to reach the degraded branch (L743).
// Sequence matters: each scenario leaves the session on the pinned mode, so pick distinct modes and run in order.
const SCEN = {
  baseline: null,                                            // factory baseline: no modelPin injected -> pinModel IS still called, base-class guard early-returns on empty optionText (writes "未配置→跳过")
  a5: "  modelPin: { model: '不存在X', optionText: '深度思考' },\n", // degraded: session now 专家模式 -> 深度思考 differs -> hits L743
  a1: "  modelPin: { optionText: '快速回答' },\n",           // success mode pin (after a5 leaves 深度思考)
  a2: "  modelPin: { optionText: '深度思考' },\n",           // success mode pin (after a1 leaves 快速回答)
};

const cmd = process.argv[2];
const sc = process.argv[3];

function lineCount(f) {
  try { return fs.readFileSync(f, 'utf8').split('\n').length; } catch { return 0; }
}

if (cmd === 'inject') {
  if (fs.existsSync(bak)) fs.unlinkSync(bak);
  fs.copyFileSync(file, bak);
  fs.mkdirSync(path.dirname(beforeFile), { recursive: true });
  fs.writeFileSync(beforeFile, String(lineCount(pinLog)));
  if (sc && SCEN[sc]) {
    let s = fs.readFileSync(file, 'utf8');
    s = s.replace(/(  captureMode: 'primary',)/, SCEN[sc] + '$1');
    fs.writeFileSync(file, s, 'utf8');
    console.log('[reprobe] injected modelPin for ' + sc);
  } else {
    console.log('[reprobe] baseline (' + sc + '): no modelPin injected');
  }
} else if (cmd === 'restore') {
  if (fs.existsSync(bak)) {
    fs.copyFileSync(bak, file);
    fs.unlinkSync(bak);
    console.log('[reprobe] yuanbao.ts restored to factory default');
  } else {
    console.log('[reprobe] no backup found, skip restore');
  }
} else if (cmd === 'dbg') {
  const tmp = process.env.TEMP || require('os').tmpdir();
  const log = path.join(tmp, 'airuntime-probe.' + sc + '.log');
  const out = path.join(ROOT, 'data', 'debug', 'modelpin-dbg.' + sc + '.txt');
  let lines = [];
  try { lines = fs.readFileSync(log, 'utf8').split('\n'); } catch { lines = []; }
  const hit = lines.filter((l) => /modelPin|切换结果|降级|前向兼容|当前已是|目标模型|步4点|选模型后/.test(l));
  fs.writeFileSync(out, hit.join('\n'), 'utf8');
  console.log('[reprobe] extracted ' + hit.length + ' modelPin lines -> ' + out);
} else if (cmd === 'save') {
  // ⚠️ off-by-one 修复（与 reprobe-qianwen-modelpin.cjs 同源，2026-09-03 千问收口发现并修复）：
  //   lineCount 用 split('\n').length 会把文件【末尾换行】算成 1 个额外的空串元素 →
  //   inject 写入 beforeFile 的计数膨胀 1 → save 用 slice(before) 从「实际末行之后 1 行」切，
  //   吃掉本轮第一条 trace。不修复时 baseline（pinModel 守卫仅写 1 行「未配置→跳过」）会被切光 → 0 字节，
  //   被误读成"pinModel 未被调用"（实为调用后立即 return）。正确起点 = 旧真实行数 = length - 1。
  const before = Math.max(0, parseInt((fs.readFileSync(beforeFile, 'utf8').trim() || '0'), 10) - 1);
  const all = fs.readFileSync(pinLog, 'utf8').split('\n');
  const fresh = all.slice(before);
  const out = path.join(ROOT, 'data', 'debug', 'model-pin.' + sc + '.log');
  fs.writeFileSync(out, fresh.join('\n'), 'utf8');
  console.log('[reprobe] saved ' + fresh.length + ' new lines -> model-pin.' + sc + '.log');
  try { fs.unlinkSync(beforeFile); } catch {}
}
