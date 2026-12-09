// 临时诊断：拆解起音高频比误差来源、字间谷构成、单元掩码结构。
import fs from 'node:fs';
import path from 'node:path';
import { decodeWav, stft } from '../src/core/voice/dsp.js';
import { segmentTake, unitFeatures } from '../src/core/analyze.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SR = 22050;
const SPACING = 0.6, NOTE_LEN = 0.48;
const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];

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
const db = (v) => 10 * Math.log10(v + 1e-20);
const pow = (x) => x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length);

const dry = load(path.join(ROOT, 'output/web/final-real-dry.wav'));
const report = JSON.parse(fs.readFileSync(path.join(ROOT, 'output/web/report-real.json'), 'utf8'));
const src = load(path.join(ROOT, 'samples/web/seg-48-54.wav'));
const B = report.boundaries;

console.log('=== 拆解：起音 HF 与元音 HF 各自与源的差 ===');
for (let k = 0; k < 8; k += 1) {
  const cs = Math.round(k * SPACING * SR), cl = Math.round(NOTE_LEN * SR);
  const oOn = dry.subarray(cs, cs + Math.round(0.06 * SR));
  const oVo = dry.subarray(cs + Math.round(0.12 * SR), cs + Math.round(0.32 * SR));
  const s0 = Math.round(B[k] * SR), s1 = Math.round(B[k + 1] * SR);
  const sOn = src.subarray(s0, s0 + Math.round(0.06 * SR));
  const sVo = src.subarray(s0 + Math.round(0.12 * SR), Math.min(s1, s0 + Math.round(0.32 * SR)));
  const a = hfRatio(oOn), b = hfRatio(oVo), c = hfRatio(sOn), d = hfRatio(sVo);
  console.log(`  第${k}字: 起音 out ${a.toFixed(2)} src ${c.toFixed(2)} (Δ ${(a - c).toFixed(2)}) | 元音 out ${b.toFixed(2)} src ${d.toFixed(2)} (Δ ${(b - d).toFixed(2)}) | 合计 ${((a - b) - (c - d)).toFixed(2)}`);
}

console.log('\n=== 单元掩码结构 ===');
const seg = segmentTake(src, SR, { takeId: 'web1', expectedCount: 8, boundaries: B });
for (const [i, u] of seg.units.entries()) {
  const n = u.voicedMask.length;
  let runs = '', prev = -1, start = 0;
  for (let t = 0; t <= n; t += 1) {
    const v = t < n ? u.voicedMask[t] : -1;
    if (v !== prev) {
      if (prev >= 0) runs += `${prev ? 'V' : 'u'}[${(start * 256 / SR * 1000).toFixed(0)}-${(t * 256 / SR * 1000).toFixed(0)}ms] `;
      prev = v; start = t;
    }
  }
  const tr = [...u.transientMask].map((v, t) => v ? t : -1).filter(t => t >= 0).map(t => (t * 256 / SR * 1000).toFixed(0));
  console.log(`  单元${i} (${(u.samples.length / SR * 1000).toFixed(0)}ms): ${runs}`);
  console.log(`     瞬态帧(ms): ${tr.join(',') || '无'}；f0 中位 ${u.f0Median.toFixed(1)}`);
}

console.log('\n=== 字间谷：dry 各段 RMS ===');
const rmsAt = (t0, len) => Math.sqrt(pow(dry.subarray(Math.round(t0 * SR), Math.round((t0 + len) * SR))));
for (let k = 0; k < 7; k += 1) {
  const gapStart = k * SPACING + NOTE_LEN, gapMid = (gapStart + (k + 1) * SPACING) / 2;
  const v = rmsAt(gapMid - 0.01, 0.02);
  const left = rmsAt(k * SPACING + NOTE_LEN - 0.1, 0.1), right = rmsAt((k + 1) * SPACING, 0.1);
  console.log(`  ${k}→${k+1}: 谷 ${(20 * Math.log10(v + 1e-12)).toFixed(1)}dBFS (t=${(gapMid - 0.01).toFixed(2)}~${(gapMid + 0.01).toFixed(2)}) 左 ${(20 * Math.log10(left + 1e-12)).toFixed(1)} 右 ${(20 * Math.log10(right + 1e-12)).toFixed(1)}`);
}
console.log('  谷窗内样本（最后字界）:', [...dry.subarray(Math.round(4.13 * SR), Math.round(4.15 * SR))].slice(0, 12).map(v => v.toExponential(2)).join(' '));
