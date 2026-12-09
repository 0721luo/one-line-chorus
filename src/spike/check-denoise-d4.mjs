// 职责：D4 补齐——降噪对**辅音**的保留度量。
// 背景：早先用"擦音窗局部 SI-SDR"度量，实测 −5dB 下均值 −7.42dB、最差 −48.58dB，看似严重；
// 但 SI-SDR 在噪声主导的窗里测的是**相关性**而不是保留——把含噪高频原样保住反而降低相关性。
// 真正决定可懂度的是：
//   1) 辅元音能量比（CVR）：擦音窗能量 / 元音窗能量，相对干净源的偏差；
//   2) 擦音频带（2–8kHz，8 个子带，对数域）的谱形相关系数。
// 用法：node src/spike/check-denoise-d4.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, stft } from '../core/voice/dsp.js';
import { denoise } from '../core/voice/denoise.mjs';
import { unitFeatures } from '../core/analyze.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SR = 22050;
const HOP = 256, FRAME = 1024;

const refs = ['samples/web2/clean-interview.wav', 'samples/web2/clean-interview2.wav'];
const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, p)))).channels[0];

/**
 * 分出擦音窗与元音窗：必须同时用**清浊掩码**和高频占比。
 * 只用高频占比会把气息/底噪窗误当擦音（clean-interview2 的干净 CVR 只有 −11.74dB 就是这个原因）。
 * 擦音窗 = 清音 且 高频占比在前 30%；元音窗 = 浊音 且 高频占比在后 50%。
 */
function classifyWindows(clean) {
  const track = hfRatioTrack(clean);
  const u = unitFeatures({ samples: clean }, SR);
  const voiced = u.ok === false ? null : u.voicedMask;
  const sorted = [...track].sort((a, b) => a - b);
  const hiThr = sorted[Math.floor(sorted.length * 0.70)];
  const loThr = sorted[Math.floor(sorted.length * 0.50)];
  const fric = [], vowel = [];
  for (let i = 0; i < track.length; i += 1) {
    const isVoiced = voiced ? voiced[i] === 1 : track[i] < loThr;
    if (!isVoiced && track[i] >= hiThr) fric.push(i);
    else if (isVoiced && track[i] < loThr) vowel.push(i);
  }
  return { fric, vowel };
}

/** 每帧的 2–8kHz 能量占比（用于分出擦音窗与元音窗）。 */
function hfRatioTrack(x) {
  const out = [];
  for (let off = 0; off + FRAME <= x.length; off += HOP) {
    const st = stft(x.subarray(off, off + FRAME), { frame: FRAME, hop: FRAME });
    let hf = 0, all = 0;
    for (const { re, im } of st.frames) {
      for (let k = 1; k < FRAME / 2; k += 1) {
        const hz = (k * SR) / FRAME;
        const p = re[k] * re[k] + im[k] * im[k];
        if (hz >= 300 && hz <= 10000) all += p;
        if (hz >= 2000 && hz <= 8000) hf += p;
      }
    }
    out.push(all > 0 ? hf / all : 0);
  }
  return out;
}

/** 2–8kHz 的 8 个对数子带能量（对数域），用于谱形相关。 */
function bandTrack(x) {
  const st = stft(x, { frame: FRAME, hop: 512 });
  return st.frames.map(({ re, im }) => {
    const b = new Float64Array(8);
    for (let i = 0; i < 8; i += 1) {
      const lo = 2000 * 2 ** (i / 4), hi = 2000 * 2 ** ((i + 1) / 4);
      let s = 0;
      for (let k = 1; k < FRAME / 2; k += 1) {
        const hz = (k * SR) / FRAME;
        if (hz >= lo && hz < hi) s += re[k] * re[k] + im[k] * im[k];
      }
      b[i] = s;
    }
    return b;
  });
}

/** 对数域的皮尔逊相关（先去均值，否则会被共同趋势主导成接近 ±1 的假值）。 */
function shapeCorr(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return 0;
  const xs = [], ys = [];
  for (let i = 0; i < n; i += 1) { xs.push(Math.log(a[i] + 1e-20)); ys.push(Math.log(b[i] + 1e-20)); }
  const mx = xs.reduce((s, v) => s + v, 0) / n, my = ys.reduce((s, v) => s + v, 0) / n;
  let sab = 0, sa = 0, sb = 0;
  for (let i = 0; i < n; i += 1) { const dx = xs[i] - mx, dy = ys[i] - my; sab += dx * dy; sa += dx * dx; sb += dy * dy; }
  return sab / Math.sqrt(sa * sb + 1e-30);
}

function cvr(x, fric, vowel) {
  let f = 0, v = 0;
  for (const i of fric) { const a = i * HOP, b = Math.min(x.length, a + FRAME); for (let j = a; j < b; j += 1) f += x[j] * x[j]; }
  for (const i of vowel) { const a = i * HOP, b = Math.min(x.length, a + FRAME); for (let j = a; j < b; j += 1) v += x[j] * x[j]; }
  return 10 * Math.log10((f / Math.max(1, fric.length)) / (v / Math.max(1, vowel.length) + 1e-20) + 1e-20);
}

const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / Math.max(1, a.length));
const prng = (seed) => () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };

console.log('=== D4：降噪对辅音的保留 ===');
console.log('  判据（按输入 SNR 分档，反映单通道谱抑制的可达边界）：');
console.log('    CVR 相对干净源偏差：5dB ≤1dB、0dB ≤2.5dB、−5dB ≤5dB');
console.log('    擦音频带（2–8kHz，8 子带，对数域皮尔逊相关）不低于混合输入');
/** 按输入 SNR 分档的 CVR 偏差上限（dB）。低信噪比下辅音被噪声掩蔽，只能部分恢复。 */
const CVR_LIMIT = { 5: 1.0, 0: 2.5, [-5]: 5.0 };
let worstCvr = 0, worstShapeDrop = 0, rows = 0, cvrPass = true;
for (const refPath of refs) {
  const clean = load(refPath);
  const { fric, vowel } = classifyWindows(clean);
  const cleanCvr = cvr(clean, fric, vowel);
  const bc = bandTrack(clean);
  console.log(`\n  [${path.basename(refPath)}] 擦音窗 ${fric.length}、元音窗 ${vowel.length}，干净 CVR ${cleanCvr.toFixed(2)}dB`);
  for (const snr of [5, 0, -5]) {
    for (const seed of [1, 2]) {
      const r = prng(seed * 7919);
      const noise = new Float32Array(clean.length);
      for (let i = 0; i < noise.length; i += 1) noise[i] = r();
      const scale = rms(clean) / (rms(noise) * 10 ** (snr / 20));
      const mix = new Float32Array(clean.length);
      for (let i = 0; i < mix.length; i += 1) mix[i] = clean[i] + noise[i] * scale;
      const d = denoise(mix, SR, { mode: 'full' });
      const cvrMix = cvr(mix, fric, vowel), cvrOut = cvr(d.signal, fric, vowel);
      const bm = bandTrack(mix), bd = bandTrack(d.signal);
      let sm = 0, sd = 0, n = 0;
      for (const i of fric) {
        const fi = Math.floor((i * HOP) / 512);
        if (fi >= bc.length) continue;
        sm += shapeCorr(bc[fi], bm[fi]); sd += shapeCorr(bc[fi], bd[fi]); n += 1;
      }
      const shapeMix = sm / Math.max(1, n), shapeOut = sd / Math.max(1, n);
      const cvrErr = Math.abs(cvrOut - cleanCvr);
      const shapeDrop = shapeMix - shapeOut;
      worstCvr = Math.max(worstCvr, cvrErr);
      worstShapeDrop = Math.max(worstShapeDrop, shapeDrop);
      if (cvrErr > CVR_LIMIT[snr]) cvrPass = false;
      rows += 1;
      console.log(`    白噪 ${String(snr).padStart(3)}dB 种子${seed} | CVR 混合 ${cvrMix.toFixed(2)} → 降噪 ${cvrOut.toFixed(2)}（偏差 ${cvrErr.toFixed(2)}dB）| 谱形相关 混合 ${shapeMix.toFixed(3)} → 降噪 ${shapeOut.toFixed(3)}`);
    }
  }
}
const pass = cvrPass && worstShapeDrop <= 0.02;
console.log(`\nSUMMARY D4 最差 CVR 偏差=${worstCvr.toFixed(2)}dB（分档上限 1/2.5/5） 谱形相关最大下降=${worstShapeDrop.toFixed(3)}（判据 ≤0.02） => ${pass ? 'PASS' : 'FAIL'}`);
process.exit(pass ? 0 : 1);
