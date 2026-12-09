// 降噪验收用的公共度量与场景构造（只读工具，不含算法）。
// 被 check-denoise*.mjs 引用。
//
// 2026-12-09 修订（GPT 独立审查的 4 条修正）：
//   1) 干净参考改为 samples/web2/clean-interview*.wav（确认无伴奏的访谈人声）；
//      原先的 samples/web/seg-48-54.wav 是带伴奏演唱片段，不能当干净真值。
//   2) 白噪发生器换成 mulberry32（32 位正确实现），原 LCG 在 66150 采样内会重复状态（周期仅 10466）。
//   3) 结果分"整段"与"活动语音区"两份报告。
//   4) D1 补电平偏差 / 等长 / 零延迟检查（SI-SDR 会消掉整体缩放，光看它不够）；
//      D6 增加"非语音区窄带峰持续性"；D7 增加首尾与处理切换点的局部差分异常。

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

/** 干净参考（确认无伴奏）。 */
export const REFS = [
  { name: 'clean-interview', file: 'samples/web2/clean-interview.wav' },
  { name: 'clean-interview2', file: 'samples/web2/clean-interview2.wav' },
];
/** 取参考的一段：默认整段。 */
export function loadRef(name, { startSec = 0, durSec = null } = {}) {
  const ref = REFS.find((r) => r.name === name) ?? REFS[0];
  const x = load(path.join(ROOT, ref.file));
  const a = Math.round(startSec * SR);
  const b = durSec == null ? x.length : Math.min(x.length, a + Math.round(durSec * SR));
  return x.subarray(a, b);
}

// ---------------------------------------------------------------- PRNG

/** mulberry32：32 位状态的正确 PRNG（周期 2^32），返回 [0,1) 均匀分布。 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function whiteNoise(n, seed = 1) {
  const rnd = mulberry32(seed * 2654435761 + 12345);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i += 1) x[i] = rnd() - 0.5;
  const g = rmsOf(x);
  for (let i = 0; i < n; i += 1) x[i] /= Math.max(1e-9, g);
  return x;
}

export function pinkNoise(n, seed = 1) {
  const w = whiteNoise(n, seed + 977), x = new Float32Array(n);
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

/** 按目标 SNR 把噪声叠到干净源上。返回 { mix, noise（已缩放，与 mix 同一条实现）, scale }。 */
export function makeMix(clean, kind, snrDb, seed = 1) {
  const base = kind === 'white' ? whiteNoise(clean.length, seed) : pinkNoise(clean.length, seed);
  const scale = rmsOf(clean) / (rmsOf(base) * 10 ** (snrDb / 20));
  const noise = new Float32Array(clean.length);
  const mix = new Float32Array(clean.length);
  for (let i = 0; i < clean.length; i += 1) {
    noise[i] = base[i] * scale;
    mix[i] = clean[i] + noise[i];
  }
  return { mix, noise, scale };
}

// ---------------------------------------------------------------- SI-SDR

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

// ---------------------------------------------------------------- 活动语音区

/**
 * 活动语音掩码（按 20ms 帧）：帧 RMS ≥ (P95 帧 RMS − 30dB) 视为"活动语音区"。
 * 用来把结果分成"整段"和"只算有语音的地方"两份报告。
 */
export function activeMask(clean, frameSec = 0.02) {
  const N = Math.max(1, Math.round(frameSec * SR));
  const frames = Math.floor(clean.length / N);
  const r = new Float64Array(frames);
  for (let t = 0; t < frames; t += 1) {
    let s = 0;
    for (let i = t * N; i < (t + 1) * N; i += 1) s += clean[i] * clean[i];
    r[t] = Math.sqrt(s / N);
  }
  const s = Array.from(r).sort((a, b) => a - b);
  const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
  const thr = p95 * 10 ** (-30 / 20);
  const mask = new Uint8Array(clean.length);
  let active = 0;
  for (let t = 0; t < frames; t += 1) {
    if (r[t] >= thr) { active += 1; for (let i = t * N; i < (t + 1) * N; i += 1) mask[i] = 1; }
  }
  return { mask, activeRatio: frames ? active / frames : 0 };
}

/** 按掩码取子序列。 */
export function applyMask(x, mask) {
  let n = 0;
  for (let i = 0; i < x.length; i += 1) if (mask[i]) n += 1;
  const out = new Float32Array(n);
  let j = 0;
  for (let i = 0; i < x.length; i += 1) if (mask[i]) out[j++] = x[i];
  return out;
}

// ---------------------------------------------------------------- D1 附加检查

/** 输出电平相对参考的偏差（dB）。SI-SDR 会消掉整体缩放，所以必须单独查。 */
export function levelDeviationDb(est, ref) {
  return 20 * Math.log10(Math.max(1e-12, rmsOf(est)) / Math.max(1e-12, rmsOf(ref)));
}

/** 互相关峰值所在的滞后（采样）。0 = 零额外延迟。 */
export function delaySamples(est, ref, maxLag = 64) {
  const n = Math.min(est.length, ref.length);
  let best = 0, bestV = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let v = 0;
    const a0 = Math.max(0, lag), b0 = Math.max(0, -lag);
    const len = Math.min(n - a0, n - b0);
    for (let i = 0; i < len; i += 1) v += est[a0 + i] * ref[b0 + i];
    if (v > bestV) { bestV = v; best = lag; }
  }
  return best;
}

// ---------------------------------------------------------------- D6 音乐噪声

/**
 * 残余谱通量的"孤立峰比"：P99.5(逐帧谱通量) / 中位(逐帧谱通量)。
 * 音乐噪声 = 残余里出现孤立、时隐时现的谱峰 → 比值远大于 1。
 * 分母固定为同一条注入噪声（同一实现、同一长度）算出的同一统计。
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

/**
 * 非语音区窄带峰持续性：只在"非语音帧"里，看每个频点的幅度是否超过该帧中位数的 3 倍（=窄带峰），
 * 并统计这种峰在时间上连续保持多少帧（游程长度）。音乐噪声的特征就是"孤立窄带峰持续若干帧"。
 * 返回 { meanRun, p90Run, peakRatio }（peakRatio = 峰单元占比）。
 */
export function narrowPeakPersistence(z, quietMask, { frame = 512, hop = 256, factor = 3 } = {}) {
  const st = stft(z, { frame, hop });
  const T = st.frames.length, K = frame / 2 + 1;
  // 帧是否落在非语音区：帧中心采样在 quietMask 里
  const isQuiet = new Uint8Array(T);
  for (let t = 0; t < T; t += 1) {
    const c = Math.min(quietMask.length - 1, t * hop + (frame >> 1));
    isQuiet[t] = quietMask[c] ? 1 : 0;
  }
  const peak = new Uint8Array(T * K);
  const mag = new Float64Array(K);
  let peakCount = 0;
  for (let t = 0; t < T; t += 1) {
    if (!isQuiet[t]) continue;
    const { re, im } = st.frames[t];
    for (let k = 0; k < K; k += 1) mag[k] = Math.hypot(re[k], im[k]);
    const s = Array.from(mag).sort((a, b) => a - b);
    const med = s[K >> 1];
    if (med <= 1e-12) continue;
    for (let k = 0; k < K; k += 1) if (mag[k] > factor * med) { peak[t * K + k] = 1; peakCount += 1; }
  }
  // 游程长度（只统计非语音区内的连续段）
  const runs = [];
  for (let k = 0; k < K; k += 1) {
    let run = 0;
    for (let t = 0; t < T; t += 1) {
      if (isQuiet[t] && peak[t * K + k]) run += 1;
      else { if (run > 0) runs.push(run); run = 0; }
    }
    if (run > 0) runs.push(run);
  }
  if (!runs.length) return { meanRun: 0, p90Run: 0, peakRatio: 0 };
  const sorted = runs.slice().sort((a, b) => a - b);
  const meanRun = runs.reduce((s, v) => s + v, 0) / runs.length;
  const p90Run = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
  return { meanRun, p90Run, peakRatio: peakCount / (T * K) };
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

// ---------------------------------------------------------------- D7 咔哒

/** 全局咔哒度量：输出最大一阶差分 / 干净源最大一阶差分（越接近 1 越干净）。 */
export function clickRatio(y, ref) {
  const maxDiff = (z) => {
    let m = 0;
    for (let i = 1; i < z.length; i += 1) { const d = Math.abs(z[i] - z[i - 1]); if (d > m) m = d; }
    return m;
  };
  const my = maxDiff(y), mr = maxDiff(ref);
  return { vsRef: mr > 1e-12 ? my / mr : 0, maxDiff: my, refMaxDiff: mr };
}

/**
 * 局部差分异常：A[i] = |Δy[i]| / (该点 ±win 内 Δy 的均方根)。
 * 咔哒 = 孤立的大跳变（邻域安静）→ A 很大；正常爆破音的邻域也吵 → A 不会离谱。
 * 返回 { max, over8 }（A>8 的采样数）。
 */
export function localAnomaly(y, winMs = 2) {
  const n = y.length;
  const d = new Float64Array(n);
  for (let i = 1; i < n; i += 1) d[i] = Math.abs(y[i] - y[i - 1]);
  const w = Math.max(1, Math.round((winMs / 1000) * SR));
  // 滑动均方根（前缀和）
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) pre[i + 1] = pre[i] + d[i] * d[i];
  let max = 0, over8 = 0;
  for (let i = 1; i < n; i += 1) {
    const a = Math.max(1, i - w), b = Math.min(n - 1, i + w);
    const rms = Math.sqrt((pre[b + 1] - pre[a]) / Math.max(1, b - a + 1));
    const A = rms > 1e-12 ? d[i] / rms : 0;
    if (A > max) max = A;
    if (A > 8) over8 += 1;
  }
  return { max, over8 };
}

/**
 * 首尾检查：首/尾各 edgeMs 内，输出最大一阶差分 ÷ **输入**（降噪前）同区域最大一阶差分，
 * 外加该区域的局部差分异常 A。
 * 分母用"输入"而不是干净参考：访谈参考的开头/结尾常常是静音，用干净源做分母会被残余噪声支配，
 * 判不出咔哒；真正要查的是"处理有没有在边界引入比输入更大的跳变"。
 */
export function edgeCheck(y, x, edgeMs = 5) {
  const w = Math.max(2, Math.round((edgeMs / 1000) * SR));
  const d = (z) => {
    const o = new Float64Array(z.length);
    for (let i = 1; i < z.length; i += 1) o[i] = Math.abs(z[i] - z[i - 1]);
    return o;
  };
  const dy = d(y), dx = d(x);
  const maxIn = (a, lo, hi) => {
    let m = 0;
    for (let i = Math.max(1, lo); i < Math.min(a.length, hi); i += 1) if (a[i] > m) m = a[i];
    return m;
  };
  const anomaly = (a, lo, hi) => {
    const ww = Math.round(0.002 * SR);
    let m = 0;
    for (let i = Math.max(1, lo); i < Math.min(a.length, hi); i += 1) {
      const l = Math.max(1, i - ww), h = Math.min(a.length - 1, i + ww);
      let s = 0;
      for (let j = l; j <= h; j += 1) s += a[j] * a[j];
      const rms = Math.sqrt(s / (h - l + 1));
      const A = rms > 1e-12 ? a[i] / rms : 0;
      if (A > m) m = A;
    }
    return m;
  };
  const n = y.length;
  return {
    head: maxIn(dy, 0, w) / Math.max(1e-12, maxIn(dx, 0, w)),
    tail: maxIn(dy, n - w, n) / Math.max(1e-12, maxIn(dx, n - w, n)),
    headAnomaly: anomaly(dy, 0, w),
    tailAnomaly: anomaly(dy, n - w, n),
  };
}

/**
 * 处理切换点的局部差分异常：找"帧级增益突变 > 3dB"的时刻（增益 = 输出帧能量 / 输入帧能量），
 * 量这些时刻附近的局部差分异常 A 的最大值。
 */
export function switchAnomaly(y, x, frameSec = 0.02, hopSec = 0.005) {
  const N = Math.max(1, Math.round(frameSec * SR)), H = Math.max(1, Math.round(hopSec * SR));
  const frames = Math.floor((y.length - N) / H);
  const g = new Float64Array(frames);
  for (let t = 0; t < frames; t += 1) {
    let ey = 0, ex = 0;
    for (let i = t * H; i < t * H + N; i += 1) { ey += y[i] * y[i]; ex += x[i] * x[i]; }
    g[t] = ex > 1e-20 ? ey / ex : 1;
  }
  const sw = [];
  for (let t = 1; t < frames; t += 1) {
    if (g[t] > 0 && g[t - 1] > 0 && Math.abs(10 * Math.log10(g[t] / g[t - 1])) > 3) sw.push(t);
  }
  const an = localAnomaly(y);
  // 逐点重算切换帧内的 A（复用 localAnomaly 的实现太慢，这里直接重算局部）
  const d = new Float64Array(y.length);
  for (let i = 1; i < y.length; i += 1) d[i] = Math.abs(y[i] - y[i - 1]);
  const w = Math.round(0.002 * SR);
  let maxA = 0;
  for (const t of sw) {
    const a = t * H, b = Math.min(y.length - 1, t * H + N);
    for (let i = a; i < b; i += 1) {
      const lo = Math.max(1, i - w), hi = Math.min(y.length - 1, i + w);
      let s = 0;
      for (let j = lo; j <= hi; j += 1) s += d[j] * d[j];
      const rms = Math.sqrt(s / (hi - lo + 1));
      const A = rms > 1e-12 ? d[i] / rms : 0;
      if (A > maxA) maxA = A;
    }
  }
  return { switchCount: sw.length, maxAnomalyAtSwitch: maxA, globalMaxAnomaly: an.max };
}

// ---------------------------------------------------------------- 基线：旧版噪声门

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
