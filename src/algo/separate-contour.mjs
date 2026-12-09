// 保留自然语调的分离：不假设每人的音高是一个定值，而是逐帧跟踪各自的音高曲线。
// 每个人仍有一个"寄存器中心"（谁在低音区、谁在高音区），但只在中心附近 ±band 半音内跟踪，
// 不把曲线压平。分离用的掩蔽跟着这条曲线走，所以输出保留原本的语调起伏。

import { stft, istft } from '../core/voice/dsp.js';

const EPS = 1e-12;

function magAt(mag, binHz, hz) {
  const pos = hz / binHz;
  const k = Math.floor(pos);
  if (k < 1 || k >= mag.length - 1) return 0;
  const f = pos - k;
  return mag[k] * (1 - f) + mag[k + 1] * f;
}

function candidates(center, bandSemitones, stepCents) {
  const half = Math.round((bandSemitones * 100) / stepCents);
  const list = [];
  for (let i = -half; i <= half; i += 1) list.push(center * Math.pow(2, (i * stepCents) / 1200));
  return list;
}

function salience(mag, binHz, f0, { harmonics = 16, maxHz = 6000 } = {}) {
  let s = 0;
  for (let h = 1; h <= harmonics; h += 1) {
    const hz = h * f0;
    if (hz >= maxHz) break;
    s += magAt(mag, binHz, hz) / h;
  }
  return s;
}

/**
 * 逐帧跟踪每个人的音高曲线（Viterbi：发射分 = 谐波显著度，转移罚 = 音高跳变的绝对值）。
 * @returns {number[][]} 每个声部一条 f0 曲线，0 表示该帧无声
 */
export function trackContours(powers, targets, binHz, {
  bandSemitones = 2.5, stepCents = 5, harmonics = 16, maxHz = 6000,
  jumpPenaltyPerSemitone = 0.18, unvoicedCost = 0.06,
} = {}) {
  const frames = powers.length;
  const cand = targets.map((t) => candidates(t, bandSemitones, stepCents));
  const cents = cand.map((list) => list.map((f) => 1200 * Math.log2(f / 440)));

  // 发射分：每帧按全局最大值归一化，便于跨声部比较
  const emit = targets.map(() => []);
  for (let t = 0; t < frames; t += 1) {
    const mag = powers[t];
    let frameMax = EPS;
    const raw = cand.map((list, v) => list.map((f) => {
      const s = salience(mag, binHz, f, { harmonics, maxHz });
      if (s > frameMax) frameMax = s;
      return s;
    }));
    cand.forEach((list, v) => {
      emit[v].push(raw[v].map((s) => s / frameMax));
    });
  }

  return targets.map((_, v) => {
    const nc = cand[v].length;
    const score = new Float64Array(nc + 1); // 末位是"无声"
    const back = new Int32Array(frames * (nc + 1));
    for (let c = 0; c < nc; c += 1) score[c] = emit[v][0][c];
    score[nc] = unvoicedCost;

    for (let t = 1; t < frames; t += 1) {
      const next = new Float64Array(nc + 1);
      const base = t * (nc + 1);
      for (let c = 0; c < nc; c += 1) {
        let best = -Infinity;
        let bestPrev = nc;
        for (let p = 0; p <= nc; p += 1) {
          const pen = p === nc ? 0 : jumpPenaltyPerSemitone * (Math.abs(cents[v][c] - cents[v][p]) / 100);
          const value = score[p] - pen;
          if (value > best) { best = value; bestPrev = p; }
        }
        next[c] = best + emit[v][t][c];
        back[base + c] = bestPrev;
      }
      // 无声状态：从任何状态过来，付一点代价
      let bestUnvoiced = -Infinity;
      for (let p = 0; p <= nc; p += 1) if (score[p] > bestUnvoiced) bestUnvoiced = score[p];
      next[nc] = bestUnvoiced + unvoicedCost;
      back[base + nc] = nc;
      score.set(next);
    }

    let state = 0;
    for (let c = 1; c <= nc; c += 1) if (score[c] > score[state]) state = c;
    const f0 = new Float32Array(frames);
    for (let t = frames - 1; t >= 0; t -= 1) {
      f0[t] = state === nc ? 0 : cand[v][state];
      state = back[t * (nc + 1) + state];
    }
    // 3 帧中值平滑，去掉孤立跳变
    const smooth = Float32Array.from(f0);
    for (let t = 1; t < frames - 1; t += 1) {
      const a = f0[t - 1];
      const b = f0[t];
      const c = f0[t + 1];
      if (a > 0 && b > 0 && c > 0) {
        const arr = [a, b, c].sort((x, y) => x - y);
        smooth[t] = arr[1];
      }
    }
    return Array.from(smooth);
  });
}

function buildMask(trackF0, others, binHz, half, { widthBins = 1.3, maxHz = 6000, floor = 0.02 } = {}) {
  const mask = new Float32Array(half).fill(floor);
  if (!(trackF0 > 0)) return mask;
  for (let h = 1; ; h += 1) {
    const hz = h * trackF0;
    if (hz >= maxHz || hz >= binHz * (half - 2)) break;
    // 与其他声部谐波撞车时降权
    let contested = 0;
    for (const other of others) {
      if (!(other > 0)) continue;
      const near = other * Math.max(1, Math.round(hz / other));
      contested = Math.max(contested, Math.exp(-0.5 * ((hz - near) / (1.2 * other)) ** 2));
    }
    const gain = 1 - 0.75 * contested;
    if (gain <= 0.02) continue;
    const center = hz / binHz;
    const halfWidth = Math.max(1.2, (trackF0 * 0.18) / binHz);
    const from = Math.max(1, Math.floor(center - 2 * halfWidth));
    const to = Math.min(half - 1, Math.ceil(center + 2 * halfWidth));
    for (let b = from; b <= to; b += 1) {
      const d = Math.abs(b - center) / halfWidth;
      const w = (d <= 1 ? 1 : Math.max(0, 1 - (d - 1))) * gain;
      if (w > mask[b]) mask[b] = w;
    }
  }
  return mask;
}

/**
 * @returns {Array<{target:number, signal:Float32Array, contour:number[]}>}
 */
export function separateWithContours(mix, sampleRate, targets, opts = {}) {
  const { frame = 2048, hop = 256 } = opts;
  const st = stft(mix, { frame, hop });
  const half = frame / 2;
  const binHz = sampleRate / frame;
  const powers = st.frames.map(({ re, im }) => Float32Array.from({ length: half }, (_, k) => Math.hypot(re[k], im[k])));
  const contours = trackContours(powers, targets, binHz, opts);
  const framesOut = targets.map(() => []);

  for (let t = 0; t < st.frames.length; t += 1) {
    const { re, im } = st.frames[t];
    for (let v = 0; v < targets.length; v += 1) {
      const own = contours[v][t];
      const others = targets.map((_, k) => (k === v ? 0 : contours[k][t]));
      const mask = buildMask(own, others, binHz, half, opts);
      const reOut = new Float32Array(frame);
      const imOut = new Float32Array(frame);
      for (let k = 0; k < half; k += 1) {
        reOut[k] = re[k] * mask[k];
        imOut[k] = im[k] * mask[k];
        const mirror = frame - k;
        if (k > 0 && mirror < frame) { reOut[mirror] = reOut[k]; imOut[mirror] = -imOut[k]; }
      }
      framesOut[v].push({ re: reOut, im: imOut });
    }
  }

  return targets.map((target, v) => {
    const signal = istft({ frames: framesOut[v], frame, hop, window: st.window }, { frame, hop, window: st.window });
    return { target, signal: signal.slice(0, mix.length), contour: contours[v] };
  });
}
