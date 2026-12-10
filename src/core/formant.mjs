// 职责：音色保真度指标——衡量"变调后音色是否还像原来"。
//
// 核心指标 formantDistance：两边各取中间一帧，Hann 窗 → FFT → 对数幅度 → 实倒谱 →
// 低 quefrency 提升（liftering）得平滑谱包络 → 两边包络在对数幅度域的 RMSE。
// 数值越小说明谱包络（共振峰位置）被保留得越好。
// 口径参考 audiojs/shift 的 scripts/metrics.js（MIT），便于和公开数据横向对比：
// 该库实测 formant 算法 0.765、psola 2.336、wsola 2.358、lola 2.342。

import { fft } from './voice/dsp.js';

const PI2 = Math.PI * 2;

function activeRegion(data, thresh = 1e-4) {
  const n = data.length;
  let peak = 0;
  for (let i = 0; i < n; i += 1) { const v = Math.abs(data[i]); if (v > peak) peak = v; }
  if (peak < 1e-12) return { start: 0, end: n };
  const floor = Math.max(thresh, peak * 1e-3);
  let start = 0;
  while (start < n && Math.abs(data[start]) < floor) start += 1;
  let end = n;
  while (end > start && Math.abs(data[end - 1]) < floor) end -= 1;
  if (end - start < 16) return { start: 0, end: n };
  return { start, end };
}

/**
 * 实倒谱谱包络（对数幅度域）。
 * @param {Float32Array} buf
 * @param {number} sampleRate
 * @param {number} N 帧长（2 的幂）
 * @param {number} lift 倒谱提升阶数；缺省 max(8, N/64)
 * @returns {Float64Array} 长度 N/2+1 的对数包络
 */
export function cepstralLogEnvelope(buf, sampleRate, N = 2048, lift) {
  const half = N >> 1;
  const { start: a, end: b } = activeRegion(buf);
  const len = b - a;
  const pos = a + Math.max(0, Math.floor((len - N) / 2));
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < N; i += 1) {
    const x = buf[pos + i] || 0;
    re[i] = x * (0.5 - 0.5 * Math.cos((PI2 * i) / (N - 1)));
  }
  fft(re, im, false);
  // 对数幅度谱（实偶对称）
  const logMag = new Float64Array(N);
  for (let k = 0; k <= half; k += 1) {
    const m = Math.hypot(re[k], im[k]);
    const v = Math.log(Math.max(1e-8, m));
    logMag[k] = v;
    if (k > 0 && k < half) logMag[N - k] = v;
  }
  // 逆变换 → 实倒谱
  const cr = Float64Array.from(logMag), ci = new Float64Array(N);
  fft(cr, ci, true);
  // 低 quefrency 提升
  const keep = lift ?? Math.max(8, Math.round(N / 64));
  const lr = new Float64Array(N), li = new Float64Array(N);
  lr[0] = cr[0];
  const c = Math.min(keep, half - 1);
  for (let n = 1; n < c; n += 1) { lr[n] = cr[n]; lr[N - n] = cr[N - n]; }
  fft(lr, li, false);
  const env = new Float64Array(half + 1);
  for (let k = 0; k <= half; k += 1) env[k] = lr[k];
  return env;
}

/**
 * 谱包络距离（对数幅度域 RMSE）。越小越好。
 *
 * gainInvariant（默认 true）会先各自减去包络均值再比——衡量的是**形状**，
 * 不受整体电平影响。这点很关键：不做去均值时，"同一信号放大 2 倍"也会得到 0.68 的距离，
 * 指标就变成在测电平而不是音色。
 * 传 gainInvariant:false 可复现 audiojs/shift 的原始口径（其公布值 0.765 等即为此口径），
 * 便于横向对比。
 */
export function formantDistance(inBuf, outBuf, sampleRate, N = 2048, opts = {}) {
  const gainInvariant = opts.gainInvariant !== false;
  // 默认只比 5kHz 以内：语音的共振峰（F1~F4）都在这个范围，更高的频段在带限素材里
  // 只有数值噪声底，对数域噪声的微小差异会把距离整体抬高（实测 2.7kHz 以上的 RMSE
  // 占总距离的一半以上，而那里根本没有信号）。
  const maxHz = opts.maxHz ?? 5000;
  const ea = cepstralLogEnvelope(inBuf, sampleRate, N);
  const eb = cepstralLogEnvelope(outBuf, sampleRate, N);
  const kMax = Math.min(ea.length, eb.length, Math.max(2, Math.floor((maxHz * N) / sampleRate) + 1));
  let ma = 0, mb = 0;
  if (gainInvariant) {
    for (let k = 0; k < kMax; k += 1) { ma += ea[k]; mb += eb[k]; }
    ma /= kMax; mb /= kMax;
  }
  let s = 0;
  for (let k = 0; k < kMax; k += 1) {
    const d = (ea[k] - ma) - (eb[k] - mb);
    s += d * d;
  }
  return Math.sqrt(s / kMax);
}

/** RMS / 峰值 / 有效区长度，用于报告。 */
export function rmsOf(x) {
  let s = 0;
  for (let i = 0; i < x.length; i += 1) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}

export function peakOf(x) {
  let p = 0;
  for (let i = 0; i < x.length; i += 1) { const v = Math.abs(x[i]); if (v > p) p = v; }
  return p;
}

/**
 * 谱包络的相关性（0~1）。和 formantDistance 互补：
 * 距离对绝对电平差敏感，相关系数忽略整体平移，只看包络形状。
 */
export function envelopeCorrelation(inBuf, outBuf, sampleRate, N = 2048) {
  const a = cepstralLogEnvelope(inBuf, sampleRate, N);
  const b = cepstralLogEnvelope(outBuf, sampleRate, N);
  const n = Math.min(a.length, b.length);
  let ma = 0, mb = 0;
  for (let k = 0; k < n; k += 1) { ma += a[k]; mb += b[k]; }
  ma /= n; mb /= n;
  let sab = 0, sa = 0, sb = 0;
  for (let k = 0; k < n; k += 1) {
    const da = a[k] - ma, db = b[k] - mb;
    sab += da * db; sa += da * da; sb += db * db;
  }
  return sab / Math.sqrt(sa * sb + 1e-30);
}
