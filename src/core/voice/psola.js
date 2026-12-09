// TD-PSOLA：把一段语音按目标音高曲线重新「唱」出来，同时保留音色（共振峰）与内容（字）。
//
// 原理：
//  1. 在原始语音上按基音周期打「基音标记」（pitch marks）。
//  2. 合成时，在输出时间轴上按目标周期放置「颗粒」，
//     每个颗粒取自源信号中某个基音标记前后各一个源周期，用汉宁窗加权后叠加。
//  3. 颗粒取自原始波形 → 频谱包络（共振峰）不变，所以音色和咬字保持；
//     颗粒的间距改成目标周期 → 音高变成目标旋律。
//
// 同时支持时间伸缩：输出时间 → 源时间 的映射由调用方给出。

/** 根据音高曲线在信号上打基音标记。 */
export function pitchMarks(x, sampleRate, track) {
  const marks = [];
  const periodAt = (sample) => {
    const t = Math.floor(sample / track.hop);
    const f0 = track.f0[Math.min(Math.max(t, 0), track.f0.length - 1)] || 0;
    return f0 > 0 ? sampleRate / f0 : 0;
  };
  const isVoiced = (sample) => {
    const t = Math.floor(sample / track.hop);
    return (track.f0[Math.min(Math.max(t, 0), track.f0.length - 1)] || 0) > 0;
  };
  // 找局部峰值（用绝对值），用于把标记吸附到波形峰值上
  const snap = (pos, period) => {
    const range = Math.max(2, Math.floor(period / 3));
    let best = pos;
    let bestV = -1;
    for (let i = Math.max(1, pos - range); i <= Math.min(x.length - 2, pos + range); i++) {
      const v = Math.abs(x[i]);
      if (v > bestV) { bestV = v; best = i; }
    }
    return best;
  };

  let pos = 0;
  while (pos < x.length) {
    const period = periodAt(pos);
    if (period > 0 && isVoiced(pos)) {
      const snapped = snap(pos, period);
      marks.push({ pos: snapped, period, voiced: true });
      pos = snapped + Math.max(2, Math.round(period));
    } else {
      // 无声段：按固定步长推进，标记为无声
      const step = Math.round(sampleRate * 0.005);
      marks.push({ pos, period: step, voiced: false });
      pos += step;
    }
  }
  return marks;
}

/**
 * PSOLA 重合成。
 * @param {Float32Array} x 源信号（用户的一段语音）
 * @param {Array} marks 基音标记
 * @param {number} sampleRate
 * @param {object} opts
 *   - outF0(tSec) 目标音高（Hz），0 表示该处无声
 *   - srcTime(tSec) 输出时间 → 源时间 的映射（秒）
 *   - outDurSec 输出时长
 *   - maxShiftSemitones 超过这个跨度的变调视为不可用（返回警告）
 */
export function psolaResynthesize(x, marks, sampleRate, { outF0, srcTime, outDurSec, maxShiftSemitones = 9 }) {
  const outLen = Math.round(outDurSec * sampleRate);
  const out = new Float32Array(outLen);
  const norm = new Float32Array(outLen);
  const warnings = [];

  // 标记按位置排序，便于二分查找最近标记
  const sorted = marks.slice().sort((a, b) => a.pos - b.pos);
  const findMark = (srcSample) => {
    let lo = 0, hi = sorted.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid].pos < srcSample) lo = mid + 1; else hi = mid;
    }
    // 取 lo 与 lo-1 中更近的
    const a = sorted[lo];
    const b = sorted[Math.max(0, lo - 1)];
    return Math.abs(a.pos - srcSample) <= Math.abs(b.pos - srcSample) ? a : b;
  };

  let outPos = 0;
  let guard = 0;
  while (outPos < outLen && guard++ < outLen * 4) {
    const tOut = outPos / sampleRate;
    const tSrc = srcTime(tOut);
    const srcSample = Math.max(0, Math.min(x.length - 1, Math.round(tSrc * sampleRate)));
    const targetF0 = outF0(tOut);
    const mark = findMark(srcSample);

    if (targetF0 > 0 && mark.voiced && mark.period > 1) {
      // 变调跨度检查
      const srcF0 = sampleRate / mark.period;
      const shift = Math.abs(12 * Math.log2(targetF0 / srcF0));
      if (shift > maxShiftSemitones && warnings.length < 8) {
        warnings.push(`t=${tOut.toFixed(2)}s 变调 ${shift.toFixed(1)} 半音（${srcF0.toFixed(0)}→${targetF0.toFixed(0)}Hz）`);
      }
      const grainLen = Math.round(mark.period * 2);
      const half = grainLen >> 1;
      const center = mark.pos;
      for (let i = -half; i <= half; i++) {
        const s = center + i;
        const d = outPos + i;
        if (s < 0 || s >= x.length || d < 0 || d >= outLen) continue;
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + half)) / grainLen);
        out[d] += x[s] * w;
        norm[d] += w;
      }
      outPos += Math.max(1, Math.round(sampleRate / targetF0));
    } else {
      // 无声段：短窗直接拷贝（辅音、气声）
      const seg = Math.max(8, Math.round(sampleRate * 0.005));
      const half = seg >> 1;
      for (let i = -half; i <= half; i++) {
        const s = srcSample + i;
        const d = outPos + i;
        if (s < 0 || s >= x.length || d < 0 || d >= outLen) continue;
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + half)) / seg);
        out[d] += x[s] * w;
        norm[d] += w;
      }
      outPos += seg;
    }
  }

  for (let i = 0; i < outLen; i++) if (norm[i] > 1e-4) out[i] /= norm[i];
  return { signal: out, warnings };
}

/**
 * WSOLA 时间伸缩（用于把用户语音拉伸到目标段落时长）。
 * 只做时间轴变换，不改音高；PSOLA 内部已经带时间映射，这里提供独立版本备用。
 */
export function wsolaStretch(x, sampleRate, factor, { frame = 1024, tolerance = 256 } = {}) {
  if (Math.abs(factor - 1) < 1e-3) return Float32Array.from(x);
  const outLen = Math.round(x.length / factor);
  const out = new Float32Array(outLen + frame);
  const norm = new Float32Array(outLen + frame);
  const hopOut = frame >> 1;
  const hopSrc = Math.round(hopOut * factor);
  let outPos = 0;
  let srcPos = 0;
  let prevEnd = 0;
  while (srcPos + frame < x.length && outPos + frame < out.length) {
    // 在容差范围内找与上一段尾部最相似的位置
    let best = srcPos;
    if (prevEnd > 0) {
      let bestScore = -Infinity;
      for (let d = -tolerance; d <= tolerance; d += 8) {
        const cand = srcPos + d;
        if (cand < 0 || cand + frame >= x.length) continue;
        let score = 0;
        for (let i = 0; i < hopOut; i += 4) score += x[cand + i] * x[prevEnd + i];
        if (score > bestScore) { bestScore = score; best = cand; }
      }
    }
    for (let i = 0; i < frame; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frame - 1));
      out[outPos + i] += x[best + i] * w;
      norm[outPos + i] += w;
    }
    prevEnd = best + hopOut;
    srcPos += hopSrc;
    outPos += hopOut;
  }
  const res = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) res[i] = norm[i] > 1e-4 ? out[i] / norm[i] : 0;
  return res;
}
