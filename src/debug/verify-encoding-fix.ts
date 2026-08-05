/**
 * 无头验证 decodeBodyBuffer（无需 headed 浏览器）：
 *   1. 把真机 claude-raw-dump.txt 作为「原始双编码 buffer」喂给 decodeBodyBuffer，
 *      确认能还原出干净中文（明朝 出现、â€ 残留=0）。
 *   2. 把一份干净中文的 UTF-8 字节喂进去，确认原样返回（零副作用）。
 *   3. 把一份纯英文 ASCII 喂进去，确认原样返回。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeBodyBuffer } from '../network/encoding.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dumpBuf = fs.readFileSync(
  path.resolve(__dirname, '../../data/protocol-probe/claude-raw-dump.txt'),
);

// 1) 真机双编码 buffer
const recovered = decodeBodyBuffer(dumpBuf);
const hasMing = recovered.includes('明朝');
const mojiLeft = (recovered.match(/â€/g) || []).length;
// 抽一段 delta.text 看是否干净
const m = recovered.match(/"text":"(# [^"\\]*(?:\\.[^"\\]*)*)"/);
console.log('【1】真机双编码 buffer 还原');
console.log('   含「明朝」:', hasMing, '  â€残留:', mojiLeft);
console.log('   首个 delta.text 片段:', m ? m[1].slice(0, 50) : '(未匹配到)');

// 2) 干净中文（零副作用）
const cleanCjk = Buffer.from('明朝历史是中国的重要朝代，太祖朱元璋建立。', 'utf8');
const out2 = decodeBodyBuffer(cleanCjk);
console.log('\n【2】干净中文零副作用:', out2 === cleanCjk.toString('utf8'));

// 3) 纯英文 ASCII（零副作用）
const ascii = Buffer.from('The Ming dynasty ruled China from 1368 to 1644.', 'utf8');
const out3 = decodeBodyBuffer(ascii);
console.log('【3】纯英文 ASCII 零副作用:', out3 === ascii.toString('utf8'));

const ok = hasMing && mojiLeft === 0 && out2 === cleanCjk.toString('utf8') && out3 === ascii.toString('utf8');
console.log('\n✅ 全部通过:', ok);
process.exit(ok ? 0 : 1);
