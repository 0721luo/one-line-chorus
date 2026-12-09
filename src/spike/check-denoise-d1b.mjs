// 诊断：干净语音被伤在哪里——按增益区间统计"干净语音能量"与"误差能量"的分布。
import { stft } from '../core/voice/dsp.js';
import { estimateNoise, powerSpectrum, computeGains, DENOISE_DEFAULTS } from '../core/voice/denoise.mjs';
import { loadClean, SR } from './check-denoise-harness.mjs';

const x = loadClean(3);
const opts = process.argv.includes('--opts') ? JSON.parse(process.argv[process.argv.indexOf('--opts') + 1]) : {};
const o = { ...DENOISE_DEFAULTS, ...opts };
const pad = o.frame;
const xp = new Float32Array(x.length + 2 * pad);
xp.set(x, pad);
const st = stft(xp, { frame: o.frame, hop: o.hop });
const T = st.frames.length, K = o.frame / 2 + 1;
const P = powerSpectrum(st, K);
const { lam, lam0, noiseFrames } = estimateNoise(P, T, K, SR, o.hop, o);
const G = computeGains(P, lam, T, K, SR, o.hop, o);
const db = (v) => 10 * Math.log10(Math.max(1e-20, v));

console.log(`噪声帧数 ${noiseFrames}/${T}；λ0 总功率 ${db(lam0.reduce((s, v) => s + v, 0)).toFixed(1)} dB；全段平均功率 ${db(P.reduce((s, v) => s + v, 0) / T).toFixed(1)} dB`);

// 帧分类：语音帧 = 帧能量前 60%
const e = new Float64Array(T);
for (let t = 0; t < T; t += 1) { let s = 0; for (let k = 0; k < K; k += 1) s += P[t * K + k]; e[t] = s; }
const es = Array.from(e).sort((a, b) => b - a);
const thr = es[Math.floor(T * 0.6)];

const buckets = [0, 0.3, 0.6, 0.8, 0.9, 0.95, 0.98, 0.995, 1.01];
const eX = new Float64Array(buckets.length), eErr = new Float64Array(buckets.length), cnt = new Float64Array(buckets.length);
for (let t = 0; t < T; t += 1) {
  if (e[t] < thr) continue; // 只看语音帧
  for (let k = 0; k < K; k += 1) {
    const g = G[t * K + k], p = P[t * K + k];
    let b = 0;
    while (b + 1 < buckets.length && g >= buckets[b + 1]) b += 1;
    eX[b] += p;
    eErr[b] += (1 - g) * (1 - g) * p;
    cnt[b] += 1;
  }
}
let totX = 0, totErr = 0;
for (let b = 0; b < buckets.length; b += 1) { totX += eX[b]; totErr += eErr[b]; }
console.log('\n语音帧内，按增益区间：');
console.log('  增益区间      | 单元数 | 干净能量占比 | 该区间误差能量 | 误差占总量');
for (let b = 0; b < buckets.length; b += 1) {
  if (cnt[b] === 0) continue;
  console.log(`  [${buckets[b]},${buckets[b + 1]})`.padEnd(18), `| ${String(cnt[b]).padStart(6)} | ${(100 * eX[b] / totX).toFixed(2).padStart(6)}%      | ${db(eErr[b]).toFixed(1).padStart(6)} dB     | ${(100 * eErr[b] / totErr).toFixed(1).padStart(5)}%`);
}
console.log(`\n语音帧总误差/干净能量 = ${(db(totErr) - db(totX)).toFixed(1)} dB（→ 语音帧局部 SDR）`);
