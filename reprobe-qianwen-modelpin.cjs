// reprobe-qianwen-modelpin.cjs -- helper for reprobe-qianwen.bat (CMD).
// Pure node (project runtime), NO PowerShell. Three commands:
//   inject <scenario>  : backup qianwen.ts, inject modelPin for scenario, record model-pin.log line count
//   restore           : restore qianwen.ts from backup (guarantees factory default)
//   save   <scenario>  : slice NEW model-pin.log lines (after backup point) -> data/debug/model-pin.<scenario>.log
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const file = path.join(ROOT, 'src', 'providers', 'qianwen.ts');
const bak = file + '.reprobe-qianwen.bak';
const beforeFile = path.join(ROOT, 'data', 'debug', '.reprobe-qianwen.before');
const pinLog = path.join(ROOT, 'data', 'debug', 'model-pin.log');

// scenario -> modelPin literal to inject (raw Chinese, single-quoted TS literal)
// Qianwen mode semantics (per 千问模型及模式切换结构报告, 2026-09-02):
//   - default mode = 快速 (aria-checked=true); pin 思考研究 to verify a REAL switch occurs.
//   - mode trigger = BUTTON:has-text("快速"); option = div[role=menuitemcheckbox]:has-text(optionText)
//   - early-return if current mode === optionText (QianwenAdapter.pinModel), so optionText must DIFFER
//     from session's current mode to exercise the switch path (not just skip).
//   - model '不存在X' is intentionally bogus -> exercises the degraded branch (保持当前模型, 模式仍钉).
//   - m1 pins a REAL model 'Qwen3.8-Max' (per 千问报告 §2.3, the "新模型" capsule) + 快速:
//     this is the model-switch SUCCESS path that the earlier 4 rounds never exercised (only a5 used a bogus name).
//   - factory default (qianwen.ts CONFIG) is now modelPin:{optionText:'快速'}, so `baseline` (no inject)
//     keeps that default and verifies the default pin lands on 快速.
// Run order is independent now (each scenario sets its own mode/model); storageState persists mode across runs.
const SCEN = {
  baseline: null,                                                    // keep factory default (now pinned 快速) -- verifies default pin lands on 快速
  a1: "  modelPin: { optionText: '快速' },\n",                       // explicit 快速 (== default, early-return path)
  a2: "  modelPin: { optionText: '思考研究' },\n",                   // mode switch to 思考研究 (verifies a REAL switch occurs)
  m1: "  modelPin: { model: 'Qwen3.6-Flash', optionText: '快速' },\n", // MODEL switch to REAL model Qwen3.6-Flash + 快速 -- verifies a FRESH switch from the currently-persisted Qwen3.8-Max (proves the v6 fix, not just reading persisted state)
  a5: "  modelPin: { model: '不存在X', optionText: '思考研究' },\n", // degraded: model 不存在 -> 保持当前; 模式钉 思考研究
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
  let s = fs.readFileSync(file, 'utf8');
  const eol = s.includes('\r\n') ? '\r\n' : '\n';
  if (sc && SCEN[sc]) {
    // factory default now HAS a modelPin line -> strip it first (CRLF-aware!), then inject the scenario value.
    // ⚠️ qianwen.ts is CRLF on Windows: a plain `},\n` strip misses the trailing \r and becomes an APPEND,
    //    producing a DUPLICATE `modelPin` key -> tsx compile error on the user's machine. Hence \r?\n + eol detect.
    s = s.replace(/\r?\n\s*modelPin:\s*\{[^}]*\},\r?\n/, eol);
    s = s.replace(/(  captureMode: 'primary',)/, SCEN[sc].replace(/\n/g, eol) + '$1');
    fs.writeFileSync(file, s, 'utf8');
    console.log('[reprobe-qianwen] injected modelPin for ' + sc);
  } else {
    // baseline: keep factory default (now pinned 快速) untouched
    console.log('[reprobe-qianwen] baseline (' + sc + '): kept factory default (pinned 快速)');
  }
} else if (cmd === 'restore') {
  if (fs.existsSync(bak)) {
    fs.copyFileSync(bak, file);
    fs.unlinkSync(bak);
    console.log('[reprobe-qianwen] qianwen.ts restored to factory default');
  } else {
    console.log('[reprobe-qianwen] no backup found, skip restore');
  }
} else if (cmd === 'dbg') {
  const tmp = process.env.TEMP || require('os').tmpdir();
  const log = path.join(tmp, 'airuntime-probe.' + sc + '.log');
  const out = path.join(ROOT, 'data', 'debug', 'modelpin-dbg.' + sc + '.txt');
  let lines = [];
  try { lines = fs.readFileSync(log, 'utf8').split('\n'); } catch { lines = []; }
  const hit = lines.filter((l) => /modelPin|切换结果|降级|前向兼容|当前已是|目标模型|千问|思考研究|快速/.test(l));
  fs.writeFileSync(out, hit.join('\n'), 'utf8');
  console.log('[reprobe-qianwen] extracted ' + hit.length + ' modelPin lines -> ' + out);
} else if (cmd === 'save') {
  // ⚠️ off-by-one 修复（2026-09-03 真机四轮暴露）：lineCount 用 split('\n').length，
  //    会把文件【末尾换行】算成 1 个额外的空串元素 → slice(before) 从错误索引开始，
  //    【吃掉每个场景的第一条 trace】。实测后果：a5 丢「千问.目标模型=不存在X」、
  //    a1/a2 丢「千问.未指定 model → 跳过模型切换」、baseline 丢「modelPin 未配置 → 跳过」
  //    —— baseline 因此变成 0 字节，被误读成"pinModel 未被调用"（实为调用后立即 return）。
  //    正确起点 = 旧真实行数 = length - 1（剔除末尾空串占位）。
  const before = Math.max(0, parseInt((fs.readFileSync(beforeFile, 'utf8').trim() || '0'), 10) - 1);
  const all = fs.readFileSync(pinLog, 'utf8').split('\n');
  const fresh = all.slice(before);
  const out = path.join(ROOT, 'data', 'debug', 'model-pin.' + sc + '.log');
  fs.writeFileSync(out, fresh.join('\n'), 'utf8');
  console.log('[reprobe-qianwen] saved ' + fresh.length + ' new lines -> model-pin.' + sc + '.log');
  try { fs.unlinkSync(beforeFile); } catch {}
}
