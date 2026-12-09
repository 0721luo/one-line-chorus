// 按「已知目标音高」把一份多人同录拆成若干路：每人分一个音，分离就有了先验。
// 做法：逐帧在每个目标音附近找真实基频 → 按该基频建谐波梳状掩蔽 → 只保留掩蔽内的能量 → 逆变换。
// 这是"知道要找谁"的分离，比盲分离简单得多，但也只在各人音高彼此分开时成立。

import { stft, istft } from '../core/voice/dsp.js';

function magAt(mag, binHz, hz) {
  const pos = hz / binHz;
  const k = Math.floor(pos);
  if (k < 1 || k >= mag.length - 1) return 0;
  const f = pos - k;
  return mag[k] * (1 - f) + mag[k + 1] * f;
}

/** 在 center 附近 ±rangeSemitones 内按 10 音分步进，取谐波加权和最大的基频。 */
export function estimateF0Near(mag, binHz, center, { rangeSemitones = 2, harmonics = 16, maxHz = 6000 } = {}) {
  const steps = Math.round((rangeSemitones * 200) / 10);
  let bestF0 = 0;
  let bestScore = -1;
  for (let i = -steps; i <= steps; i += 1) {
    const f0 = center * Math.pow(2, (i * 10) / 1200);
    let score = 0;
    for (let h = 1; h <= harmonics; h += 1) {
      const hz = h * f0;
      if (hz >= maxHz) break;
      score += magAt(mag, binHz, hz) / h; // 1/h 加权：低次谐波更可信
    }
    if (score > bestScore) { bestScore = score; bestF0 = f0; }
  }
  return bestF0;
}

function buildMask(f0, binHz, half, { harmonicWidth = 0.5, maxHz = 6000, softFloor = 0.02 } = {}) {
  const mask = new Float32Array(half).fill(softFloor);
  if (!(f0 > 0)) return mask;
  for (let h = 1; ; h += 1) {
    const hz = h * f0;
    if (hz >= maxHz || hz >= binHz * (half - 2)) break;
    const center = hz / binHz;
    const halfWidth = Math.max((f0 * harmonicWidth) / binHz, 1.2);
    const from = Math.max(1, Math.floor(center - 2 * halfWidth));
    const to = Math.min(half - 1, Math.ceil(center + 2 * halfWidth));
    for (let b = from; b <= to; b += 1) {
      const d = Math.abs(b - center) / halfWidth;
      const w = d <= 1 ? 1 : Math.max(0, 1 - (d - 1));
      if (w > mask[b]) mask[b] = w;
    }
  }
  return mask;
}

/**
 * @returns {Array<{target:number, f0Track:Float32Array, signal:Float32Array}>}
 */
export function separateByTargets(mix, sampleRate, targets, opts = {}) {
  const {
    frame = 2048, hop = 512, rangeSemitones = 2,
    harmonicWidth = 0.5, maxHz = 6000, softFloor = 0.02,
  } = opts;
  const st = stft(mix, { frame, hop });
  const binHz = sampleRate / frame;
  const half = frame / 2;
  const outFrames = targets.map(() => []);
  const f0Tracks = targets.map(() => new Float32Array(st.frames.length));

  for (let t = 0; t < st.frames.length; t += 1) {
    const { re, im } = st.frames[t];
    const mag = new Float32Array(half);
    for (let k = 0; k < half; k += 1) mag[k] = Math.hypot(re[k], im[k]);
    for (let vi = 0; vi < targets.length; vi += 1) {
      const f0 = estimateF0Near(mag, binHz, targets[vi], { rangeSemitones, maxHz });
      f0Tracks[vi][t] = f0;
      const mask = buildMask(f0, binHz, half, { harmonicWidth, maxHz, softFloor });
      const re2 = new Float32Array(frame);
      const im2 = new Float32Array(frame);
      for (let k = 0; k < half; k += 1) {
        const m = mask[k];
        re2[k] = re[k] * m;
        im2[k] = im[k] * m;
        const mirror = frame - k;
        if (k > 0 && mirror < frame) { re2[mirror] = re2[k]; im2[mirror] = -im2[k]; }
      }
      outFrames[vi].push({ re: re2, im: im2 });
    }
  }

  return targets.map((target, vi) => {
    const signal = istft(
      { frames: outFrames[vi], frame, hop, window: st.window },
      { frame, hop, window: st.window },
    );
    return { target, f0Track: f0Tracks[vi], signal: signal.slice(0, mix.length) };
  });
}

/** 有符号 SI-SDR（dB），越大越接近参考信号。要求两段已对齐、等长。 */
export function siSdr(est, ref) {
  const n = Math.min(est.length, ref.length);
  let dot = 0;
  let rr = 0;
  for (let i = 0; i < n; i += 1) { dot += est[i] * ref[i]; rr += ref[i] * ref[i]; }
  const a = rr > 1e-12 ? dot / rr : 0;
  let sig = 0;
  let err = 0;
  for (let i = 0; i < n; i += 1) {
    const s = a * ref[i];
    sig += s * s;
    const e = est[i] - s;
    err += e * e;
  }
  return 10 * Math.log10(sig / Math.max(1e-12, err));
}
