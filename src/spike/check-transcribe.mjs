// 职责：验证 S2 扒谱——用**已知旋律**的人声总线做真值，看扒出来的音程序列是否正确。
// 真值来源：output/replace/tigers-a-vocal.wav 是按两只老虎模板合成的人声，旋律已知。
// 判据：扒出来的 MIDI 序列与期望序列做最长公共子序列（LCS），匹配率要达标。
// 用法：node src/spike/check-transcribe.mjs [人声总线.wav] [旋律.json]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav } from '../core/voice/dsp.js';
import { transcribe } from './transcribe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const vocalPath = process.argv[2] ?? path.join(ROOT, 'output/replace/tigers-a-vocal.wav');
const melodyPath = process.argv[3] ?? path.join(ROOT, 'src/spike/melodies/liang-zhi-lao-hu.json');
const report = JSON.parse(fs.readFileSync(path.join(path.dirname(vocalPath), `${path.basename(vocalPath, '.wav').replace(/-vocal$/, '')}.json`), 'utf8'));
const melody = JSON.parse(fs.readFileSync(melodyPath, 'utf8'));

const w = decodeWav(new Uint8Array(fs.readFileSync(vocalPath)));
const tr = transcribe(w.channels[0], w.sampleRate);

// 期望序列：报告里每个音的 target 频率 → MIDI
const expected = report.rows.map((r) => Math.round(69 + 12 * Math.log2(r.target / 440)));
const got = tr.notes.map((n) => n.midiRounded);

/** 最长公共子序列长度（允许 ±tolerance 半音）。 */
function lcs(a, b, tolerance = 0) {
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const ok = Math.abs(a[i - 1] - b[j - 1]) <= tolerance;
      d[i][j] = ok ? d[i - 1][j - 1] + 1 : Math.max(d[i - 1][j], d[i][j - 1]);
    }
  }
  return d[m][n];
}

console.log('=== S2 扒谱回归 ===');
console.log(`  输入：${path.relative(ROOT, vocalPath)}（已知旋律：${melody.name ?? path.basename(melodyPath)}）`);
console.log(`  期望 ${expected.length} 个音，扒出 ${got.length} 个音符`);
const hit = lcs(expected, got, 0), hit1 = lcs(expected, got, 1);
const rate = expected.length ? hit / expected.length : 0;
const rate1 = expected.length ? hit1 / expected.length : 0;
console.log(`  精确匹配 ${hit}/${expected.length}（${(rate * 100).toFixed(1)}%）；±1 半音 ${hit1}/${expected.length}（${(rate1 * 100).toFixed(1)}%）`);
console.log(`  期望序列：${expected.join(' ')}`);
console.log(`  扒出序列：${got.slice(0, 60).join(' ')}${got.length > 60 ? ' …' : ''}`);
console.log(`  音符数比：${(got.length / expected.length).toFixed(2)}（>1.5 说明切得偏碎）`);

const pass = rate1 >= 0.8;
console.log(`\n  ${pass ? 'PASS' : 'FAIL'}（判据：±1 半音匹配率 ≥ 80%）`);
process.exit(pass ? 0 : 1);
