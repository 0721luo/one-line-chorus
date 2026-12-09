// 职责：吐字相关的客观指标——起音高频比、字间能量谷、辅元音比。对成品干声与源单元各算一遍。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, stft } from '../core/voice/dsp.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'output', 'web');
const SR = 22050;
const NOTE_LEN = 0.48;
const SPACING = 0.6;

const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];
const pow = (x) => x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length);
const db = (v) => 10 * Math.log10(v + 1e-20);

/** 2–6kHz 能量 / 0.3–10kHz 能量（dB），用 STFT 谱。 */
function hfRatio(seg) {
  const st = stft(seg, { frame: 1024, hop: 512 });
  let hf = 0, all = 0;
  for (const { re, im } of st.frames) {
    for (let k = 1; k < 512; k += 1) {
      const hz = (k * SR) / 1024;
      const p = re[k] * re[k] + im[k] * im[k];
      if (hz >= 300 && hz <= 10000) all += p;
      if (hz >= 2000 && hz <= 6000) hf += p;
    }
  }
  return all > 0 ? 10 * Math.log10(hf / all) : -Infinity;
}

const dry = load(path.join(OUT, 'final-real-dry.wav'));
const report = JSON.parse(fs.readFileSync(path.join(OUT, 'report-real.json'), 'utf8'));
const src = load(path.join(ROOT, 'samples', 'web', 'seg-48-54.wav'));
const B = report.boundaries;

console.log('=== 起音高频比（2–6kHz 占比） ===');
const rows = [];
for (let k = 0; k < 8; k += 1) {
  const coreStart = Math.round(k * SPACING * SR);
  const coreLen = Math.round(NOTE_LEN * SR);
  const onset = dry.subarray(coreStart, coreStart + Math.round(0.06 * SR));
  const vowel = dry.subarray(coreStart + Math.round(0.12 * SR), coreStart + Math.round(0.32 * SR));
  // 源单元
  const s0 = Math.round(B[k] * SR), s1 = Math.round(B[k + 1] * SR);
  const sOnset = src.subarray(s0, s0 + Math.round(0.06 * SR));
  const sVowel = src.subarray(s0 + Math.round(0.12 * SR), Math.min(s1, s0 + Math.round(0.32 * SR)));
  const oHf = hfRatio(onset), vHf = hfRatio(vowel);
  const sHf = hfRatio(sOnset);
  rows.push({ k, out: +(oHf - vHf).toFixed(2), src: +(sHf - hfRatio(sVowel)).toFixed(2) });
  console.log(`  第 ${k} 字：输出 ${(oHf - vHf).toFixed(2)}dB，源 ${(sHf - hfRatio(sVowel)).toFixed(2)}dB`);
}
const diffs = rows.map((r) => Math.abs(r.out - r.src)).sort((a, b) => a - b);
console.log(`  与源差距：中位 ${diffs[4].toFixed(2)}dB，最大 ${diffs[7].toFixed(2)}dB`);

console.log('\n=== 字间能量谷（5ms RMS） ===');
const rmsAt = (t0, len) => Math.sqrt(pow(dry.subarray(Math.round(t0 * SR), Math.round((t0 + len) * SR))));
const valleys = [];
for (let k = 0; k < 7; k += 1) {
  const gapStart = k * SPACING + NOTE_LEN;
  const gapMid = (gapStart + (k + 1) * SPACING) / 2;
  const v = rmsAt(gapMid - 0.01, 0.02);
  const left = rmsAt(k * SPACING + NOTE_LEN - 0.1, 0.1);
  const right = rmsAt((k + 1) * SPACING, 0.1);
  const ref = Math.min(left, right);
  const depth = 20 * Math.log10(v / Math.max(1e-9, ref));
  valleys.push(depth);
  console.log(`  第 ${k}→${k + 1} 字界：谷 ${20 * Math.log10(v + 1e-12).toFixed(1)}dBFS，比弱侧低 ${(-depth).toFixed(1)}dB`);
}
const depthOk = valleys.every((d) => d <= -15);
console.log(`  最浅谷 ${(-Math.max(...valleys)).toFixed(1)}dB，要求 ≥15dB：${depthOk ? 'PASS' : 'FAIL'}`);
