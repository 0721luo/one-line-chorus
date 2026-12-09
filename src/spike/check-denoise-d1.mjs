// 诊断：D1 干净直通误差分解（按 语音帧/噪声帧 × 频带），定位是"背景被压掉"还是"语音被伤到"。
import { stft } from '../core/voice/dsp.js';
import { denoise, DENOISE_DEFAULTS } from '../core/voice/denoise.mjs';
import { loadClean, sdrScale, SR } from './check-denoise-harness.mjs';

const o = { ...DENOISE_DEFAULTS };
const x = loadClean(3);
const d = denoise(x, SR);
const y = d.signal;
const a = sdrScale(y, x);
const db = (v) => 10 * Math.log10(Math.max(1e-20, v));

// 逐样本误差
const err = new Float32Array(x.length);
for (let i = 0; i < x.length; i += 1) err[i] = y[i] - a * x[i];

const N = Math.round(0.02 * SR);
const frames = Math.floor(x.length / N);
const e = new Float64Array(frames);
for (let t = 0; t < frames; t += 1) {
  let s = 0;
  for (let i = t * N; i < (t + 1) * N; i += 1) s += x[i] * x[i];
  e[t] = s / N;
}
const es = Array.from(e).sort((p, q) => p - q);
const thr = es[Math.floor(frames * 0.4)]; // 能量最低 40% 视为"间隙"

let eSpeech = 0, ePause = 0, rSpeech = 0, rPause = 0;
for (let t = 0; t < frames; t += 1) {
  for (let i = t * N; i < (t + 1) * N; i += 1) {
    if (e[t] >= thr) { eSpeech += err[i] * err[i]; rSpeech += x[i] * x[i]; }
    else { ePause += err[i] * err[i]; rPause += x[i] * x[i]; }
  }
}
console.log('=== D1 误差分解 ===');
console.log(`语音帧：误差能量 ${db(eSpeech).toFixed(1)} dB，参考能量 ${db(rSpeech).toFixed(1)} dB → 局部 SDR ${(db(rSpeech) - db(eSpeech)).toFixed(1)} dB`);
console.log(`间隙帧：误差能量 ${db(ePause).toFixed(1)} dB，参考能量 ${db(rPause).toFixed(1)} dB → 局部 SDR ${(db(rPause) - db(ePause)).toFixed(1)} dB`);
console.log(`总误差占比：语音帧 ${(100 * eSpeech / (eSpeech + ePause)).toFixed(1)}%，间隙帧 ${(100 * ePause / (eSpeech + ePause)).toFixed(1)}%`);

// 频带分解
const st = stft(x, { frame: 512, hop: 256 });
const K = 257;
const bands = [[0, 8], [8, 20], [20, 40], [40, 80], [80, 160], [160, 257]];
const stE = stft(err, { frame: 512, hop: 256 });
const hz = (k) => (k * SR) / 512;
console.log('\n频带      | 干净功率 | 误差功率 | 局部SDR');
for (const [b0, b1] of bands) {
  let p = 0, q = 0;
  for (let t = 0; t < st.frames.length; t += 1) {
    for (let k = b0; k < b1; k += 1) {
      p += st.frames[t].re[k] ** 2 + st.frames[t].im[k] ** 2;
      q += stE.frames[t].re[k] ** 2 + stE.frames[t].im[k] ** 2;
    }
  }
  console.log(`${String(hz(b0).toFixed(0)).padStart(5)}-${String(hz(b1).toFixed(0)).padEnd(5)} | ${db(p).toFixed(1)}  | ${db(q).toFixed(1)}  | ${(db(p) - db(q)).toFixed(1)} dB`);
}
