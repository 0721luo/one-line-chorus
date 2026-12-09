// 音高检测（YIN）与音高曲线工具。
// YIN 的优点是抗噪好、对说话声这种带共振峰的信号也稳定。

import { bandpass, fft } from './dsp.js';

/**
 * 单帧 YIN：返回 { f0, confidence }，无声返回 { f0: 0, confidence: 0 }。
 * 原理：先算差分函数 d(τ)，再做累积均值归一化 d'(τ)，
 * 取第一个低于阈值的谷值（避免取到倍频/半频）。
 */
export function yinFrame(frame, sampleRate, { threshold = 0.12, minF0 = 70, maxF0 = 900 } = {}) {
  const half = Math.floor(frame.length / 2);
  const minTau = Math.max(2, Math.floor(sampleRate / maxF0));
  const maxTau = Math.min(half - 1, Math.ceil(sampleRate / minF0));
  if (maxTau <= minTau) return { f0: 0, confidence: 0 };

  const diff = new Float32Array(maxTau + 1);
  for (let tau = 1; tau <= maxTau; tau++) {
    let s = 0;
    for (let i = 0; i < half; i++) {
      const d = frame[i] - frame[i + tau];
      s += d * d;
    }
    diff[tau] = s;
  }

  const cmnd = new Float32Array(maxTau + 1);
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= maxTau; tau++) {
    running += diff[tau];
    cmnd[tau] = running > 0 ? (diff[tau] * tau) / running : 1;
  }

  // 找第一个低于阈值的谷
  let tau = minTau;
  while (tau <= maxTau) {
    if (cmnd[tau] < threshold) {
      while (tau + 1 <= maxTau && cmnd[tau + 1] < cmnd[tau]) tau++;
      break;
    }
    tau++;
  }
  if (tau > maxTau || cmnd[tau] >= threshold) {
    // 找不到明显周期：取全局最小，若仍很高则判为无声
    let best = minTau;
    for (let t = minTau; t <= maxTau; t++) if (cmnd[t] < cmnd[best]) best = t;
    if (cmnd[best] > 0.35) return { f0: 0, confidence: 0 };
    tau = best;
  }

  // 抛物线插值提高精度
  let refined = tau;
  if (tau > 1 && tau < maxTau) {
    const a = cmnd[tau - 1], b = cmnd[tau], c = cmnd[tau + 1];
    const denom = 2 * (2 * b - a - c);
    if (denom !== 0) refined = tau + (c - a) / denom;
  }
  const f0 = sampleRate / refined;
  if (f0 < minF0 || f0 > maxF0) return { f0: 0, confidence: 0 };
  return { f0, confidence: 1 - cmnd[tau] };
}

/**
 * 整段音高跟踪。返回逐帧的 f0 / confidence / voiced。
 * 可选先做带通（人声频段），提高在有伴奏时的稳健性。
 */
export function pitchTrack(x, sampleRate, {
  frame = 2048, hop = 512, band = null, threshold = 0.12, minF0 = 70, maxF0 = 900,
} = {}) {
  const src = band ? bandpass(x, sampleRate, band[0], band[1]) : x;
  const n = Math.max(1, Math.floor((src.length - frame) / hop) + 1);
  const f0 = new Float32Array(n);
  const confidence = new Float32Array(n);
  const voiced = new Uint8Array(n);
  const buf = new Float32Array(frame);
  for (let t = 0; t < n; t++) {
    const off = t * hop;
    for (let i = 0; i < frame; i++) buf[i] = off + i < src.length ? src[off + i] : 0;
    const r = yinFrame(buf, sampleRate, { threshold, minF0, maxF0 });
    f0[t] = r.f0;
    confidence[t] = r.confidence;
    voiced[t] = r.f0 > 0 ? 1 : 0;
  }
  return { f0, confidence, voiced, hop, frame, hopSec: hop / sampleRate, sampleRate };
}

/** 中值滤波，去掉孤立的音高跳变。 */
export function medianFilter(arr, k = 5) {
  const out = Float32Array.from(arr);
  const half = Math.floor(k / 2);
  const win = [];
  for (let i = 0; i < arr.length; i++) {
    win.length = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(arr.length - 1, i + half); j++) {
      if (arr[j] > 0) win.push(arr[j]);
    }
    if (win.length) {
      win.sort((a, b) => a - b);
      out[i] = win[Math.floor(win.length / 2)];
    }
  }
  return out;
}

export function hzToMidi(hz) {
  return hz > 0 ? 69 + 12 * Math.log2(hz / 440) : 0;
}

export function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** 在音高曲线上按时间取样（线性插值，无声段返回 0）。 */
export function f0At(track, tSec) {
  const idx = tSec / track.hopSec;
  const i0 = Math.floor(idx);
  if (i0 < 0 || i0 >= track.f0.length - 1) return track.f0[Math.min(Math.max(i0, 0), track.f0.length - 1)] || 0;
  const a = track.f0[i0];
  const b = track.f0[i0 + 1];
  if (a > 0 && b > 0) return a + (b - a) * (idx - i0);
  return idx - i0 < 0.5 ? a : b;
}

/**
 * 谐波显著度音高跟踪（用于「有伴奏时找人声」）。
 *
 * YIN 只看时域周期性，容易锁到伴奏里更强的低音/和弦音。
 * 这里对每个候选基频计算：
 *   显著度 = 各次谐波处的频谱幅度之和
 *   明亮度 = 400Hz 以上谐波能量占比（人声谐波分布广，伴奏低音/和弦集中在低频）
 *   得分 = 显著度 × (0.25 + 0.75 × 明亮度)
 * 再做时间连续性平滑，避免逐帧乱跳。
 */
export function salientPitchTrack(x, sampleRate, {
  frame = 2048, hop = 512, fmin = 90, fmax = 900, harmonics = 14, highBandHz = 400, topHz = 3600,
  minScore = 0.02, maxJumpSemitones = 4,
} = {}) {
  const binHz = sampleRate / frame;
  const cands = [];
  for (let c = 0; c <= 12 * Math.log2(fmax / fmin) / 0.1; c++) cands.push(fmin * Math.pow(2, (c * 0.1) / 12));
  const n = Math.max(1, Math.floor((x.length - frame) / hop) + 1);
  const f0 = new Float32Array(n);
  const score = new Float32Array(n);
  const mag = new Float32Array(frame / 2);
  const re = new Float32Array(frame);
  const im = new Float32Array(frame);
  const win = new Float32Array(frame);
  for (let i = 0; i < frame; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frame - 1));

  const magAt = (hz) => {
    const pos = hz / binHz;
    const k = Math.floor(pos);
    if (k < 1 || k >= frame / 2 - 1) return 0;
    const frac = pos - k;
    return mag[k] * (1 - frac) + mag[k + 1] * frac;
  };

  for (let t = 0; t < n; t++) {
    const off = t * hop;
    let energy = 0;
    for (let i = 0; i < frame; i++) {
      const s = off + i < x.length ? x[off + i] : 0;
      re[i] = s * win[i];
      im[i] = 0;
      energy += s * s;
    }
    if (energy < 1e-7) { f0[t] = 0; score[t] = 0; continue; }
    fft(re, im, false);
    for (let k = 0; k < frame / 2; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);

    let best = 0;
    let bestScore = 0;
    for (const f of cands) {
      let total = 0;
      let high = 0;
      for (let h = 1; h <= harmonics; h++) {
        const hz = h * f;
        if (hz >= topHz) break;
        const m = magAt(hz);
        total += m;
        if (hz >= highBandHz) high += m;
      }
      if (total <= 0) continue;
      const bright = high / total;
      const s = total * (0.25 + 0.75 * bright);
      if (s > bestScore) { bestScore = s; best = f; }
    }
    // 归一化得分，便于判断是否有声
    const norm = bestScore / (Math.sqrt(energy) * frame * 0.5 + 1e-9);
    score[t] = norm;
    f0[t] = norm >= minScore ? best : 0;
  }

  // 时间连续性：与上一帧相差过大且得分没有明显优势时，沿用上一帧
  const smoothed = Float32Array.from(f0);
  for (let t = 1; t < n; t++) {
    if (f0[t] <= 0) continue;
    const prev = smoothed[t - 1];
    if (prev > 0) {
      const jump = Math.abs(12 * Math.log2(f0[t] / prev));
      if (jump > maxJumpSemitones && score[t] < score[t - 1] * 1.3) smoothed[t] = prev;
    }
  }
  return { f0: medianFilter(smoothed, 5), score, hop, frame, hopSec: hop / sampleRate, sampleRate, voiced: Uint8Array.from(smoothed, (v) => (v > 0 ? 1 : 0)) };
}

/** 把曲线里短于 maxGapFrames 的无声缺口用线性插值填平（避免掩蔽漏掉人声）。 */
export function fillGaps(f0, maxGapFrames = 8) {
  const out = Float32Array.from(f0);
  const n = f0.length;
  let i = 0;
  while (i < n) {
    if (f0[i] > 0) { i++; continue; }
    let j = i;
    while (j < n && f0[j] <= 0) j++;
    const gap = j - i;
    const left = i > 0 ? f0[i - 1] : 0;
    const right = j < n ? f0[j] : 0;
    if (gap <= maxGapFrames && left > 0 && right > 0) {
      for (let k = i; k < j; k++) {
        const t = (k - i + 1) / (gap + 1);
        out[k] = left + (right - left) * t;
      }
    }
    i = j;
  }
  return out;
}

/** 统计一段曲线的音域信息。 */
export function f0Stats(f0, voiced) {
  const vals = [];
  for (let i = 0; i < f0.length; i++) if (f0[i] > 0 && (!voiced || voiced[i])) vals.push(f0[i]);
  if (!vals.length) return { count: 0, min: 0, max: 0, median: 0, mean: 0 };
  vals.sort((a, b) => a - b);
  const sum = vals.reduce((s, v) => s + v, 0);
  return {
    count: vals.length,
    min: vals[0],
    max: vals[vals.length - 1],
    median: vals[Math.floor(vals.length / 2)],
    mean: sum / vals.length,
  };
}
