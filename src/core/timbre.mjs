// 职责：音色保真的度量与可行性探针——把"参考距离"从 spectral-check 抽到核心层，
// 让匹配器在分配阶段就能剔除过不了音色门禁的候选（否则会选出一个指标不合格的单元）。

import { stft } from './voice/dsp.js';
import { synthVowel } from './voice/synth.mjs';

/** 谐波包络：在 h·f0 处取 ±2 bin 能量和（dB），到 4500Hz。 */
export function harmonicEnvelope(x, f0, sampleRate) {
  if (!(f0 > 0) || !(x instanceof Float32Array) || !x.length) return null;
  const frame = 2048;
  const st = stft(x, { frame, hop: 1024 });
  const mag = new Float64Array(frame / 2 + 1);
  for (const { re, im } of st.frames) for (let k = 0; k <= frame / 2; k += 1) mag[k] += Math.hypot(re[k], im[k]);
  for (let k = 0; k < mag.length; k += 1) mag[k] /= Math.max(1, st.frames.length);
  const binHz = sampleRate / frame;
  const pts = [];
  for (let h = 1; h * f0 <= 4500; h += 1) {
    const k = Math.round((h * f0) / binHz);
    let e = 0;
    for (let j = k - 2; j <= k + 2; j += 1) if (j > 0 && j < mag.length) e += mag[j] ** 2;
    pts.push([Math.log2(h * f0), 10 * Math.log10(e + 1e-12)]);
  }
  return pts;
}

/** 两个谐波包络在公共谐波上的距离（去均值后的 RMS，dB）。 */
export function harmonicDistance(a, b) {
  if (!a || !b) return null;
  const n = Math.min(a.length, b.length);
  if (n < 3) return null;
  const d = [];
  for (let i = 0; i < n; i += 1) d.push(a[i][1] - b[i][1]);
  const mean = d.reduce((s, v) => s + v, 0) / d.length;
  return Math.sqrt(d.reduce((s, v) => s + (v - mean) ** 2, 0) / d.length);
}

/**
 * 与"真值共振峰参考"的距离：把已知元音共振峰按移调比例缩放后，在目标 f0 下合成参考。
 * @returns {number|null} dB
 */
export function referenceDistance(core, targetHz, durSec, formants, formantScale, sampleRate) {
  if (!formants) return null;
  const ref = synthVowel({ f0: targetHz, durSec, formants, formantScale, sr: sampleRate });
  return harmonicDistance(harmonicEnvelope(core, targetHz, sampleRate), harmonicEnvelope(ref, targetHz, sampleRate));
}

/**
 * 构造匹配器用的音色探针。
 * @param {object} cfg { truth, sampleRate, gateDb, resynth(unit,hz,durSec,sr)→{ok,coreSamples}, topK }
 * @returns {(unit, hz, durSec, noteIndex) => ({feasible:boolean, distance:number|null})}
 */
export function makeTimbreProbe(cfg) {
  const { truth, sampleRate, gateDb, resynth } = cfg;
  const takes = truth?.takes || [];
  return (unit, hz, durSec, noteIndex) => {
    const take = takes.find((t) => t.id === unit.takeId);
    const scale = 2 ** (((take?.transposeSemitones) ?? 0) / 12);
    const vowel = truth?.vowels?.[noteIndex];
    const formants = truth?.formants?.[vowel];
    if (!formants) return { feasible: true, distance: null };
    const r = resynth(unit, hz, durSec, sampleRate);
    if (r.ok === false) return { feasible: false, distance: null };
    const d = referenceDistance(r.coreSamples, hz, durSec, formants, scale, sampleRate);
    if (d === null) return { feasible: true, distance: null };
    return { feasible: d <= gateDb, distance: d };
  };
}
