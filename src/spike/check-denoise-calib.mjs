// 标定：最小统计交叉校验的偏差补偿 biasQ（纯噪声下，5% 分位相对真实噪声功率的倍数）。
import { stft } from '../core/voice/dsp.js';
import { DENOISE_DEFAULTS } from '../core/voice/denoise.mjs';
import { whiteNoise, pinkNoise, SR } from './check-denoise-harness.mjs';

const o = { ...DENOISE_DEFAULTS };
const measure = (gen, seed, lenSec) => {
  const n = gen(Math.round(lenSec * SR), seed);
  for (let i = 0; i < n.length; i += 1) n[i] *= 0.1;
  const pad = o.frame;
  const xp = new Float32Array(n.length + 2 * pad);
  xp.set(n, pad);
  const st = stft(xp, { frame: o.frame, hop: o.hop });
  const T = st.frames.length, K = o.frame / 2 + 1;
  // 真实噪声功率谱 = 时间平均
  const P = new Float64Array(T * K);
  for (let t = 0; t < T; t += 1) {
    const { re, im } = st.frames[t];
    for (let k = 0; k < K; k += 1) P[t * K + k] = re[k] * re[k] + im[k] * im[k];
  }
  // 平滑（时间 αs + 频率 freqSmooth）
  const Sf = new Float64Array(T * K);
  const S = new Float64Array(K);
  const r = o.freqSmooth;
  for (let t = 0; t < T; t += 1) {
    const off = t * K;
    for (let k = 0; k < K; k += 1) S[k] = t === 0 ? P[off + k] : o.alphaS * S[k] + (1 - o.alphaS) * P[off + k];
    for (let k = 0; k < K; k += 1) {
      let s = 0, c = 0;
      for (let d = -r; d <= r; d += 1) { const kk = k + d; if (kk >= 0 && kk < K) { s += S[kk]; c += 1; } }
      Sf[off + k] = s / c;
    }
  }
  const col = new Float64Array(T);
  const qi = Math.floor(T * o.noiseQuantileMs);
  let sumTrue = 0, sumQ = 0;
  for (let k = 0; k < K; k += 1) {
    let pTrue = 0;
    for (let t = 0; t < T; t += 1) { col[t] = Sf[t * K + k]; pTrue += P[t * K + k]; }
    col.sort();
    sumTrue += pTrue / T;
    sumQ += col[qi];
  }
  return { T, ratio: sumTrue / sumQ, db: 10 * Math.log10(sumTrue / sumQ) };
};

console.log('标定 biasQ（真实噪声功率 / 5%分位）：');
for (const [name, gen] of [['white', whiteNoise], ['pink', pinkNoise]]) {
  for (const len of [3, 6, 12]) {
    const rs = [1, 2, 3].map((s) => measure(gen, s, len));
    const avg = rs.reduce((s, r) => s + r.ratio, 0) / rs.length;
    console.log(`  ${name} ${len}s (T=${rs[0].T})：${rs.map((r) => r.ratio.toFixed(3)).join(' / ')} → 均值 ${avg.toFixed(3)}（${(10 * Math.log10(avg)).toFixed(2)}dB）`);
  }
}
