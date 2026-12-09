// 临时诊断：打印第 7 字前几帧的谐波幅度与噪声形状，定位高频过剩的来源。
import fs from 'node:fs';
import path from 'node:path';
import { decodeWav, fft } from '../src/core/voice/dsp.js';
import { segmentTake } from '../src/core/analyze.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SR = 22050, FRAME = 1024, HOP = 256;
const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];
const BOUNDARIES = [0.35, 1.20, 1.63, 2.22, 2.95, 3.58, 4.45, 5.13, 5.60];
const src = load(path.join(ROOT, 'samples/web/seg-48-54.wav'));
const seg = segmentTake(src, SR, { takeId: 'web1', expectedCount: 8, boundaries: BOUNDARIES });
const u = seg.units[7];

function frameMag(x, off) {
  const re = new Float64Array(FRAME), im = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i += 1) {
    const s = off + i >= 0 && off + i < x.length ? x[off + i] : 0;
    re[i] = s * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FRAME - 1)));
  }
  fft(re, im, false);
  const mag = new Float64Array(FRAME / 2 + 1);
  for (let k = 0; k <= FRAME / 2; k += 1) mag[k] = Math.hypot(re[k], im[k]);
  return mag;
}
function cepstralEnvelope(mag, order = 26) {
  const half = FRAME / 2;
  const logMag = new Float64Array(FRAME);
  for (let k = 0; k <= half; k += 1) logMag[k] = Math.log(mag[k] + 1e-9);
  for (let k = half + 1; k < FRAME; k += 1) logMag[k] = logMag[FRAME - k];
  const re = Float64Array.from(logMag), im = new Float64Array(FRAME);
  fft(re, im, false);
  for (let q = order + 1; q < FRAME - order; q += 1) { re[q] = 0; im[q] = 0; }
  fft(re, im, true);
  const env = new Float64Array(half + 1);
  for (let k = 0; k <= half; k += 1) env[k] = Math.exp(Math.max(-30, Math.min(30, re[k])));
  return env;
}
function trueEnvelope(mag, order = 26, iters = 3) {
  let env = cepstralEnvelope(mag, order);
  for (let it = 0; it < iters; it += 1) {
    const lifted = new Float64Array(mag.length);
    for (let k = 0; k < mag.length; k += 1) lifted[k] = Math.max(env[k], mag[k]);
    env = cepstralEnvelope(lifted, order);
  }
  return env;
}
function medianFloor(mag, width) {
  const n = mag.length, out = new Float64Array(n), buf = new Float64Array(2 * width + 1);
  const half = width >> 1;
  for (let k = 0; k < n; k += 1) {
    const a = Math.max(0, k - half), b = Math.min(n - 1, k + half);
    let m = 0;
    for (let j = a; j <= b; j += 1) buf[m++] = mag[j] * mag[j];
    const view = buf.subarray(0, m); view.sort();
    out[k] = m % 2 ? view[m >> 1] : 0.5 * (view[(m >> 1) - 1] + view[m >> 1]);
  }
  return out;
}
const binHz = SR / FRAME;
const db = (v) => 20 * Math.log10(v + 1e-12);
for (const t of [0, 1, 2, 3]) {
  const mag = frameMag(u.samples, t * HOP);
  const env = trueEnvelope(mag);
  const f0 = u.f0Frames[t] || 0;
  console.log(`\n=== 源帧 ${t}（f0=${f0.toFixed(1)}，voiced=${u.voicedMask[t]}） ===`);
  console.log('  频点(Hz)   mag(dB)   env(dB)   floor(dB)');
  const floor = medianFloor(mag, Math.max(7, Math.round((f0 || 456) / binHz)));
  for (const hz of [200, 300, 400, 600, 900, 1300, 1800, 2500, 3500, 5000, 7000]) {
    const k = Math.round(hz / binHz);
    console.log(`  ${String(hz).padStart(6)}  ${db(mag[k]).toFixed(1).padStart(8)}  ${db(env[k]).toFixed(1).padStart(8)}  ${db(Math.sqrt(floor[k])).toFixed(1).padStart(8)}`);
  }
  // 谐波峰 vs 包络
  if (f0 > 0) {
    const rows = [];
    for (let h = 1; h <= 12; h += 1) {
      const k0 = Math.round(h * f0 / binHz);
      let pk = 0; for (let j = k0 - 1; j <= k0 + 1; j += 1) pk = Math.max(pk, mag[j]);
      rows.push(`h${h}@${(h * f0).toFixed(0)}Hz peak ${db(pk).toFixed(1)} env ${db(env[k0]).toFixed(1)} fine ${(pk / env[k0]).toFixed(2)}`);
    }
    console.log('  ' + rows.join('\n  '));
  }
}
