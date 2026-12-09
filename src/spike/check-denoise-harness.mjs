// 降噪验收用的公共度量与场景构造（只读工具，不含算法）。
// 被 check-denoise*.mjs 引用。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, stft } from '../core/voice/dsp.js';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '../..');
export const SR = 22050;

export const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];
export const rmsOf = (x) => {
  let s = 0;
  for (let i = 0; i < x.length; i += 1) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
};
export const dbOf = (v) => 10 * Math.log10(v + 1e-20);

/** SI-SDR（尺度无关）。a = <est,ref>/<ref,ref>；SDR = 10log10(Σ(a·ref)² / Σ(est−a·ref)²)。 */
export function siSdr(est, ref) {
  let dot = 0, rr = 0;
  const n = Math.min(est.length, ref.length);
  for (let i = 0; i < n; i += 1) { dot += est[i] * ref[i]; rr += ref[i] * ref[i]; }
  const a = rr > 0 ? dot / rr : 0;
  let eTarget = 0, eNoise = 0;
  for (let i = 0; i < n; i += 1) {
    const t = a * ref[i];
    eTarget += t * t;
    const e = est[i] - t;
    eNoise += e * e;
  }
  return dbOf(eTarget / Math.max(1e-20, eNoise));
}

/** SI-SDR 的最优缩放系数 a（用于算残余）。 */
export function sdrScale(est, ref) {
  let dot = 0, rr = 0;
  const n = Math.min(est.length, ref.length);
  for (let i = 0; i < n; i += 1) { dot += est[i] * ref[i]; rr += ref[i] * ref[i]; }
  return rr > 0 ? dot / rr : 0;
}

export function whiteNoise(n, seed = 7) {
  const x = new Float32Array(n);
  let s = seed;
  const r = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff - 0.5; };
  for (let i = 0; i < n; i += 1) x[i] = r();
  const g = rmsOf(x);
  for (let i = 0; i < n; i += 1) x[i] /= Math.max(1e-9, g);
  return x;
}

export function pinkNoise(n, seed = 11) {
  const w = whiteNoise(n, seed), x = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < n; i += 1) {
    b0 = 0.99765 * b0 + w[i] * 0.0990460;
    b1 = 0.96300 * b1 + w[i] * 0.2965164;
    b2 = 0.57000 * b2 + w[i] * 1.0526913;
    x[i] = b0 + b1 + b2 + w[i] * 0.1848;
  }
  const g = rmsOf(x);
  for (let i = 0; i < n; i += 1) x[i] /= Math.max(1e-9, g);
  return x;
}

/** 按目标 SNR 把噪声叠到干净源上。返回 { mix, noise（已缩放）, scale }。 */
export function makeMix(clean, kind, snrDb, seed = null) {
  const base = kind === 'white' ? whiteNoise(clean.length, seed ?? 7) : pinkNoise(clean.length, seed ?? 11);
  const scale = rmsOf(clean) / (rmsOf(base) * 10 ** (snrDb / 20));
  const noise = new Float32Array(clean.length);
  const mix = new Float32Array(clean.length);
  for (let i = 0; i < clean.length; i += 1) {
    noise[i] = base[i] * scale;
    mix[i] = clean[i] + noise[i];
  }
  return { mix, noise, scale };
}

/**
 * 残余谱通量的"孤立峰比"：P99.5(逐帧谱通量) / 中位(逐帧谱通量)。
 * 音乐噪声 = 残余里出现孤立、时隐时现的谱峰 → 比值远大于 1。
 * 与参考噪声（纯噪声）同一算法算出的基线相比，比值应 ≤ 1.5。
 */
export function fluxPeakRatio(z, frame = 512, hop = 256) {
  const st = stft(z, { frame, hop });
  const T = st.frames.length;
  if (T < 4) return { ratio: 0, median: 0, p995: 0 };
  const K = frame / 2 + 1;
  const prev = new Float64Array(K);
  const flux = new Float64Array(T - 1);
  for (let t = 0; t < T; t += 1) {
    const { re, im } = st.frames[t];
    const cur = new Float64Array(K);
    for (let k = 0; k < K; k += 1) cur[k] = Math.hypot(re[k], im[k]);
    if (t > 0) {
      let f = 0;
      for (let k = 0; k < K; k += 1) { const d = cur[k] - prev[k]; if (d > 0) f += d; }
      flux[t - 1] = f;
    }
    prev.set(cur);
  }
  const sorted = Array.from(flux).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length * 0.5)];
  const p995 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.995))];
  return { ratio: median > 1e-12 ? p995 / median : 0, median, p995 };
}

/** 峭度比（辅助证据）：残余各频点幅度分布的峭度均值 / 纯噪声同一统计。>1 提示音乐噪声。 */
export function kurtosisRatio(residual, noise) {
  const stat = (z) => {
    const st = stft(z, { frame: 512, hop: 256 });
    const T = st.frames.length, K = 512 / 2 + 1;
    const m1 = new Float64Array(K), m2 = new Float64Array(K), m3 = new Float64Array(K), m4 = new Float64Array(K);
    for (let t = 0; t < T; t += 1) {
      const { re, im } = st.frames[t];
      for (let k = 0; k < K; k += 1) {
        const v = Math.hypot(re[k], im[k]);
        const v2 = v * v;
        m1[k] += v; m2[k] += v2; m3[k] += v2 * v; m4[k] += v2 * v2;
      }
    }
    let sum = 0, cnt = 0;
    for (let k = 1; k < K - 1; k += 1) {
      const mean = m1[k] / T;
      const e2 = m2[k] / T, e3 = m3[k] / T, e4 = m4[k] / T;
      const var2 = e2 - mean * mean;
      if (var2 <= 1e-18) continue;
      const k4 = e4 - 4 * mean * e3 + 6 * mean * mean * e2 - 3 * mean ** 4;
      sum += k4 / (var2 * var2);
      cnt += 1;
    }
    return cnt ? sum / cnt : 0;
  };
  const a = stat(residual), b = stat(noise);
  return b > 1e-12 ? a / b : 0;
}

/** 咔哒度量：输出最大一阶差分 / 干净源最大一阶差分（越接近 1 越干净）。 */
export function clickRatio(y, ref) {
  const maxDiff = (z) => {
    let m = 0;
    for (let i = 1; i < z.length; i += 1) { const d = Math.abs(z[i] - z[i - 1]); if (d > m) m = d; }
    return m;
  };
  const p999 = (z) => {
    const d = new Float64Array(z.length - 1);
    for (let i = 1; i < z.length; i += 1) d[i - 1] = Math.abs(z[i] - z[i - 1]);
    const s = Array.from(d).sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * 0.999))];
  };
  const my = maxDiff(y), mr = maxDiff(ref);
  const py = p999(y);
  return {
    vsRef: mr > 1e-12 ? my / mr : 0,       // 主判据：≤ 4
    outlier: py > 1e-12 ? my / py : 0,     // 辅助：最大跳变 / P99.9 跳变（孤立尖峰检测）
  };
}

/** 基线：上一版噪声门（20ms 包络 + 10% 分位噪声底 + 非语音段 −24dB）。 */
export function noiseGate(x, sampleRate, opts = {}) {
  const frameSec = opts.frameSec ?? 0.02;
  const floorDb = opts.floorDb ?? -24;
  const threshDb = opts.threshDb ?? 10;
  const smoothSec = opts.smoothSec ?? 0.05;
  const N = Math.max(1, Math.round(frameSec * sampleRate));
  const frames = Math.ceil(x.length / N);
  const rms = new Float32Array(frames);
  for (let t = 0; t < frames; t += 1) {
    let e = 0;
    const a = t * N, b = Math.min(x.length, a + N);
    for (let i = a; i < b; i += 1) e += x[i] * x[i];
    rms[t] = Math.sqrt(e / Math.max(1, b - a));
  }
  const sorted = Array.from(rms).sort((p, q) => p - q);
  const noise = Math.max(1e-6, sorted[Math.floor(frames * 0.1)]);
  const thresh = noise * 10 ** (threshDb / 20);
  const floorGain = 10 ** (floorDb / 20);
  const gain = new Float32Array(frames).fill(1);
  for (let t = 0; t < frames; t += 1) gain[t] = rms[t] >= thresh ? 1 : floorGain;
  const k = Math.max(1, Math.round(smoothSec / frameSec));
  const smooth = new Float32Array(frames);
  for (let t = 0; t < frames; t += 1) {
    let s = 0, c = 0;
    for (let d = -k; d <= k; d += 1) {
      const i = t + d;
      if (i >= 0 && i < frames) { s += gain[i]; c += 1; }
    }
    smooth[t] = s / c;
  }
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i += 1) {
    const t = Math.floor(i / N);
    const t0 = Math.min(frames - 1, t), t1 = Math.min(frames - 1, t + 1);
    const fr = (i - t * N) / N;
    y[i] = x[i] * (smooth[t0] * (1 - fr) + smooth[t1] * fr);
  }
  return { ok: true, signal: y, stats: { noiseRms: noise, threshold: thresh } };
}

export const CLEAN_PATH = path.join(ROOT, 'samples/web/seg-48-54.wav');
export const loadClean = (sec = 3) => load(CLEAN_PATH).subarray(0, Math.round(sec * SR));
