// 职责：Vocaloid 式源-滤波器重合成（v3）——谐波支路与噪声支路分别按源帧 RMS 标定，噪声按源谱塑形；
// 帧中心对齐，平滑只在稳定浊音段生效，起音/清浊过渡不做平滑。
// 依据：GPT-6.2 审计——旧版两路电平差 43.9dB、噪声未塑形、帧中心偏 23ms、平滑抹掉起音。

import { fft } from './dsp.js';

const FRAME = 1024;
const HOP = 256;
const TWO_PI = 2 * Math.PI;

/** 从 off 开始的 1024 点 Hann 窗幅度谱。 */
function frameMag(x, off) {
  const re = new Float64Array(FRAME), im = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i += 1) {
    const s = off + i >= 0 && off + i < x.length ? x[off + i] : 0;
    re[i] = s * (0.5 - 0.5 * Math.cos(TWO_PI * i / (FRAME - 1)));
  }
  fft(re, im, false);
  const mag = new Float64Array(FRAME / 2 + 1);
  for (let k = 0; k <= FRAME / 2; k += 1) mag[k] = Math.hypot(re[k], im[k]);
  return mag;
}

/** 倒谱平滑包络（线性幅度）。 */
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

/**
 * @param {object} unit 含 samples / f0Frames / voicedMask / transientMask
 * @param {number} targetHz 目标基频
 * @param {number} targetDurSec 目标时值
 * @param {number} sampleRate 采样率
 * @param {object} opts { cepOrder, vibratoCents, noiseGain }
 */
export function resynthesize2(unit, targetHz, targetDurSec, sampleRate, opts = {}) {
  const x = unit?.samples, mask = unit?.voicedMask, f0Frames = unit?.f0Frames, transient = unit?.transientMask;
  if (!(x instanceof Float32Array) || !x.length) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '缺少波形' };
  if (!Number.isFinite(targetHz) || targetHz < 70 || targetHz > 1200) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '目标音高越界' };
  const srcDur = x.length / sampleRate;
  const stretch = targetDurSec / srcDur;
  if (!(stretch >= 0.5 && stretch <= 2)) return { ok: false, code: 'NO_FEASIBLE_MATCH', message: '时长比越界' };

  const cepOrder = opts.cepOrder ?? 26;
  const vibDepthCents = opts.vibratoCents ?? 0;
  const length = Math.round(targetDurSec * sampleRate);
  const frames = Math.ceil(length / HOP) + 2;
  const binHz = sampleRate / FRAME;
  const maxH = Math.min(96, Math.floor(Math.min(5000, sampleRate / 2) / targetHz));
  const hann = Float64Array.from({ length: FRAME }, (_, i) => 0.5 - 0.5 * Math.cos(TWO_PI * i / (FRAME - 1)));

  // 逐输出帧：帧中心对齐到源帧中心（旧版少了 FRAME/2 偏移）。
  const amps = new Array(frames);
  const voicedW = new Float32Array(frames);
  const transW = new Uint8Array(frames);
  const srcRms = new Float32Array(frames);
  const envOf = new Array(frames);
  for (let t = 0; t < frames; t += 1) {
    const outCenter = t * HOP + HOP / 2;
    const srcCenter = outCenter / stretch;
    const srcStart = Math.round(srcCenter - FRAME / 2);
    const si = Math.max(0, Math.min(Math.floor(srcCenter / HOP), Math.floor(x.length / HOP) - 1));
    const mag = frameMag(x, srcStart);
    const env = cepstralEnvelope(mag, cepOrder);
    const srcF0 = f0Frames && f0Frames[si] >= 70 && f0Frames[si] <= 1200 ? f0Frames[si] : targetHz;
    const a = new Float32Array(maxH + 1);
    for (let h = 1; h <= maxH; h += 1) {
      const outK = Math.min(env.length - 1, Math.round((h * targetHz) / binHz));
      const srcK = Math.min(mag.length - 1, Math.round((h * srcF0) / binHz));
      const srcEnv = env[Math.min(env.length - 1, srcK)] + 1e-9;
      const fine = Math.min(20, Math.max(0.05, mag[srcK] / srcEnv));
      a[h] = env[outK] * fine;
    }
    let e = 0;
    for (let i = 0; i < FRAME; i += 1) { const v = x[srcStart + i] || 0; e += v * v; }
    srcRms[t] = Math.sqrt(e / FRAME);
    voicedW[t] = mask ? (mask[si] === 1 ? 1 : 0) : 1;
    transW[t] = transient ? (transient[si] === 1 ? 1 : 0) : 0;
    amps[t] = a;
    envOf[t] = env;
  }

  // 平滑只在"连续三帧都是稳定浊音且无瞬态"时生效。
  {
    const orig = amps.map((a) => Float32Array.from(a));
    for (let t = 1; t + 1 < frames; t += 1) {
      if (!(voicedW[t - 1] && voicedW[t] && voicedW[t + 1])) continue;
      if (transW[t - 1] || transW[t] || transW[t + 1]) continue;
      const a = amps[t], p = orig[t - 1], q = orig[t + 1];
      for (let h = 1; h <= maxH; h += 1) a[h] = 0.25 * p[h] + 0.5 * a[h] + 0.25 * q[h];
    }
  }

  // 清浊权重：3 帧滑动（原来的 7 帧会把过渡糊掉）。
  const smoothW = new Float32Array(frames);
  for (let t = 0; t < frames; t += 1) {
    let s = 0, n = 0;
    for (let d = -1; d <= 1; d += 1) {
      const i = t + d;
      if (i >= 0 && i < frames) { s += voicedW[i]; n += 1; }
    }
    smoothW[t] = s / n;
  }

  // 支路 1：谐波（逐样本连续相位）
  const H = new Float32Array(length);
  const step = (TWO_PI * targetHz) / sampleRate;
  for (let n = 0; n < length; n += 1) {
    const ft = n / HOP;
    const t0 = Math.min(frames - 1, Math.floor(ft));
    const fr = ft - t0;
    const a0 = amps[t0], a1 = amps[Math.min(frames - 1, t0 + 1)];
    const vib = n / sampleRate;
    const f0 = targetHz * 2 ** ((vibDepthCents * Math.sin(TWO_PI * 5.5 * vib)) / 1200);
    const st = (TWO_PI * f0) / sampleRate;
    let s = 0;
    for (let h = 1; h <= maxH; h += 1) {
      const A = a0[h] * (1 - fr) + a1[h] * fr;
      if (A > 1e-6) s += A * Math.sin(h * st * n);
    }
    H[n] = s;
  }

  // 支路 2：噪声（按源谱塑形，逐帧 IFFT + 重叠相加）
  const N = new Float32Array(length);
  const norm = new Float32Array(length);
  let seed = 987654321;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  for (let t = 0; t < frames; t += 1) {
    const pos = t * HOP;
    if (pos >= length) break;
    const re = new Float64Array(FRAME), im = new Float64Array(FRAME);
    const env = envOf[t];
    for (let k = 1; k < FRAME / 2; k += 1) {
      const mag = env[Math.min(env.length - 1, k)];
      const ph = rand() * TWO_PI;
      re[k] = mag * Math.cos(ph); im[k] = mag * Math.sin(ph);
      re[FRAME - k] = re[k]; im[FRAME - k] = -im[k];
    }
    fft(re, im, true);
    for (let i = 0; i < FRAME; i += 1) {
      const d = pos + i;
      if (d < 0 || d >= length) continue;
      N[d] += re[i] * hann[i];
      norm[d] += hann[i];
    }
  }
  for (let i = 0; i < length; i += 1) N[i] = norm[i] > 1e-6 ? N[i] / norm[i] : 0;

  // 支路电平标定：按源帧 RMS 分配给浊音/清音，先算每帧两路实际 RMS，再逐样本插值增益。
  const frameRms = (buf, t) => {
    const a = Math.max(0, t * HOP), b = Math.min(length, a + HOP);
    if (b <= a) return 0;
    let e = 0;
    for (let i = a; i < b; i += 1) e += buf[i] * buf[i];
    return Math.sqrt(e / (b - a));
  };
  const gainV = new Float32Array(frames), gainN = new Float32Array(frames);
  for (let t = 0; t < frames; t += 1) {
    const target = srcRms[t];
    const w = smoothW[t];
    const rv = frameRms(H, t), rn = frameRms(N, t);
    gainV[t] = rv > 1e-6 ? (w * target) / rv : 0;
    gainN[t] = rn > 1e-6 ? ((1 - w) * target) / rn : 0;
  }
  const y = new Float32Array(length);
  for (let n = 0; n < length; n += 1) {
    const ft = n / HOP;
    const t0 = Math.min(frames - 1, Math.floor(ft));
    const fr = ft - t0;
    const gv = gainV[t0] * (1 - fr) + gainV[Math.min(frames - 1, t0 + 1)] * fr;
    const gn = gainN[t0] * (1 - fr) + gainN[Math.min(frames - 1, t0 + 1)] * fr;
    y[n] = gv * H[n] + gn * N[n];
  }

  // 全局电平校准到源 RMS，避免档位漂移
  let srcE = 0, outE = 0;
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i += 1) { srcE += x[i] * x[i]; outE += y[i] * y[i]; }
  if (outE > 1e-12) {
    const g = Math.sqrt(srcE / outE);
    for (let i = 0; i < length; i += 1) y[i] *= g;
  }
  const fadeIn = Math.max(1, Math.round(0.005 * sampleRate));
  const fadeOut = Math.max(1, Math.round(0.015 * sampleRate));
  for (let i = 0; i < fadeIn && i < length; i += 1) y[i] *= i / fadeIn;
  for (let i = 0; i < fadeOut && i < length; i += 1) y[length - 1 - i] *= i / fadeOut;
  return { ok: true, signal: y };
}
