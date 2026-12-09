// 诊断：D6 的孤立峰到底来自"语音失真"还是"残余噪声"。
// 用同一组增益分别作用在干净源 S 与噪声 N 上（STFT 线性：G·(S+N) = G·S + G·N），
// 残余 = (G·S − a·S) + G·N，分别量两部分的谱通量峰比。
import { stft, istft } from '../core/voice/dsp.js';
import { estimateNoise, powerSpectrum, computeGains, DENOISE_DEFAULTS } from '../core/voice/denoise.mjs';
import { loadClean, makeMix, sdrScale, fluxPeakRatio, SR } from './check-denoise-harness.mjs';

const clean = loadClean(3);
const o = { ...DENOISE_DEFAULTS };
const pad = o.frame;

function applyGain(sig, G, T, K) {
  const xp = new Float32Array(sig.length + 2 * pad);
  xp.set(sig, pad);
  const st = stft(xp, { frame: o.frame, hop: o.hop });
  for (let t = 0; t < T; t += 1) {
    const { re, im } = st.frames[t];
    for (let k = 0; k < K; k += 1) {
      const g = G[t * K + k];
      re[k] *= g; im[k] *= g;
      if (k > 0 && k < K - 1) { const m = o.frame - k; re[m] *= g; im[m] *= g; }
    }
  }
  const y = istft(st, { frame: o.frame, hop: o.hop, window: st.window });
  const out = new Float32Array(sig.length);
  for (let i = 0; i < sig.length; i += 1) out[i] = y[pad + i] ?? 0;
  return out;
}

for (const [kind, snr] of [['white', 5], ['pink', 5], ['white', -5], ['pink', -5]]) {
  const { mix, noise } = makeMix(clean, kind, snr);
  const xp = new Float32Array(mix.length + 2 * pad);
  xp.set(mix, pad);
  const st = stft(xp, { frame: o.frame, hop: o.hop });
  const T = st.frames.length, K = o.frame / 2 + 1;
  const P = powerSpectrum(st, K);
  const { lam } = estimateNoise(P, T, K, SR, o.hop, o);
  const G = computeGains(P, lam, T, K, SR, o.hop, o);
  const sOut = applyGain(clean, G, T, K);
  const nOut = applyGain(noise, G, T, K);
  const a = sdrScale(sOut, clean);
  const dist = new Float32Array(clean.length), resN = nOut;
  for (let i = 0; i < clean.length; i += 1) dist[i] = sOut[i] - a * clean[i];
  const e = (v) => { let s = 0; for (let i = 0; i < v.length; i += 1) s += v[i] * v[i]; return 10 * Math.log10(s + 1e-20); };
  const fNoise = fluxPeakRatio(noise).ratio;
  console.log(`${kind} ${snr}dB：`);
  console.log(`  残余噪声 G·N      能量 ${e(resN).toFixed(1)}dB  通量峰比 ${fluxPeakRatio(resN).ratio.toFixed(2)}（纯噪声基线 ${fNoise.toFixed(2)}，比值 ${(fluxPeakRatio(resN).ratio / fNoise).toFixed(2)}）`);
  console.log(`  语音失真 (G−a)·S  能量 ${e(dist).toFixed(1)}dB  通量峰比 ${fluxPeakRatio(dist).ratio.toFixed(2)}（比值 ${(fluxPeakRatio(dist).ratio / fNoise).toFixed(2)}）`);
}
