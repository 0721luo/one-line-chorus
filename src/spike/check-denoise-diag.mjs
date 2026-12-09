// 诊断：干净语音被毁的原因定位（按频带看增益与噪声估计）。
import { stft } from '../core/voice/dsp.js';
import { estimateNoise, powerSpectrum, computeGains, DENOISE_DEFAULTS } from '../core/voice/denoise.mjs';
import { loadClean, whiteNoise, makeMix, rmsOf, SR } from './check-denoise-harness.mjs';

const o = { ...DENOISE_DEFAULTS };
const x = loadClean(3);
const pad = o.frame;
const run = (sig) => {
  const xp = new Float32Array(sig.length + 2 * pad);
  xp.set(sig, pad);
  const st = stft(xp, { frame: o.frame, hop: o.hop });
  const T = st.frames.length, K = o.frame / 2 + 1;
  const P = powerSpectrum(st, K);
  const { lam } = estimateNoise(P, T, K, SR, o.hop, o);
  const G = computeGains(P, lam, T, K, SR, o.hop, o);
  return { P, lam, G, T, K };
};
const db = (v) => 10 * Math.log10(Math.max(1e-20, v));
const hz = (k) => (k * SR) / o.frame;

function report(name, sig) {
  const { P, lam, G, T, K } = run(sig);
  console.log(`\n=== ${name} ===`);
  // 语音帧 = 帧总能量前 50%
  const e = new Float64Array(T);
  for (let t = 0; t < T; t += 1) { let s = 0; for (let k = 0; k < K; k += 1) s += P[t * K + k]; e[t] = s; }
  const es = Array.from(e).sort((a, b) => b - a);
  const thr = es[Math.floor(T * 0.5)];
  const bands = [[0, 8], [8, 20], [20, 40], [40, 80], [80, 160], [160, 257]];
  console.log('  频带(Hz)      | 语音帧平均增益 | 噪声帧平均增益 | 语音功率 | 估计噪声 | 真实底噪(5%分位)');
  for (const [a, b] of bands) {
    let gs = 0, gc = 0, gn = 0, ps = 0, ls = 0, q = [];
    for (let k = a; k < b; k += 1) {
      for (let t = 0; t < T; t += 1) {
        const speech = e[t] >= thr;
        if (speech) { gs += G[t * K + k]; ps += P[t * K + k]; } else { gn += G[t * K + k]; }
        ls += lam[t * K + k];
        q.push(P[t * K + k]);
      }
    }
    q.sort((p, r) => p - r);
    const p5 = q[Math.floor(q.length * 0.05)];
    const nS = [...Array(T).keys()].filter((t) => e[t] >= thr).length * (b - a);
    const nN = T * (b - a) - nS;
    console.log(`  ${String(hz(a).toFixed(0)).padStart(5)}-${String(hz(b).toFixed(0)).padEnd(5)} | ${(gs / nS).toFixed(3)}          | ${(gn / nN).toFixed(3)}          | ${db(ps / nS).toFixed(1)}    | ${db(ls / (T * (b - a))).toFixed(1)}   | ${db(p5).toFixed(1)}`);
  }
}

report('干净语音', x);
const m5 = makeMix(x, 'white', 5);
report('白噪 5dB 混合', m5.mix);
