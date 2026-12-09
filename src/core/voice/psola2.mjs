// 职责：浊音 PSOLA 与清音/瞬态 WSOLA 双路合成；仅复制源波形颗粒以保共振峰。
// 决策：不调用旧版清音分支；15ms 对称过渡，所有逐帧移调超限均拒绝并保留来源定位。
import { pitchMarks } from './psola.js';
export const CONTRACT_VERSION = 'v2';
const fail = (code, message) => ({ ok: false, code, message });

/** WSOLA：20ms 窗、50% 重叠，归一化相关搜索；中心补边避免首尾周期性零洞。 */
function wsola(x, sr, length) {
  const out = new Float32Array(length), norm = new Float32Array(length);
  const half = Math.max(8, Math.round(sr * 0.01)), hop = half, tolerance = Math.round(sr * 0.005);
  let previous = null;
  for (let pos = 0; pos < length + half; pos += hop) {
    const mapped = Math.round(pos * x.length / length);
    let best = Math.min(x.length - 1, mapped), scoreBest = -Infinity;
    if (previous !== null) for (let delta = -tolerance; delta <= tolerance; delta++) {
      const cand = mapped + delta;
      if (cand < 0 || cand >= x.length) continue;
      let dot = 0, aa = 0, bb = 0;
      for (let j = -half; j < 0; j += 4) {
        const a = x[cand + j] || 0, b = x[previous + hop + j] || 0;
        dot += a * b; aa += a * a; bb += b * b;
      }
      const score = dot / Math.sqrt(aa * bb + 1e-20) - 1e-5 * Math.abs(delta);
      if (score > scoreBest) { scoreBest = score; best = cand; }
    }
    for (let j = -half; j <= half; j++) {
      const d = pos + j, s = best + j;
      if (d < 0 || d >= length || s < 0 || s >= x.length) continue;
      const w = 0.5 + 0.5 * Math.cos(Math.PI * j / half);
      out[d] += x[s] * w; norm[d] += w;
    }
    previous = best;
  }
  for (let i = 0; i < length; i++) out[i] = norm[i] > 1e-8 ? out[i] / norm[i] : x[Math.min(x.length - 1, Math.round(i * x.length / length))];
  return out;
}

/**
 * 纯函数；unit 使用局部 samples、1024/256 特征。成功 {ok,signal,voicedMask,transientMask}。
 * targetHz 恒定；targetDurSec 为核心段秒数。超 12 半音拒绝，由调用者重新匹配歌手。
 */
export function psola2(unit, targetHz, targetDurSec, sampleRate) {
  const x = unit?.samples, f0 = unit?.f0Frames, mask = unit?.voicedMask;
  if (!(x instanceof Float32Array) || !x.length || !x.every(Number.isFinite) || !Number.isFinite(sampleRate) || sampleRate < 2400 || !Number.isFinite(targetHz) || targetHz < 70 || targetHz > 1200)
    return fail('PITCH_TRACK_FAILED', '波形、采样率或目标音高无效');
  if (!Number.isFinite(targetDurSec) || targetDurSec <= 0 || targetDurSec / (x.length / sampleRate) < 0.5 || targetDurSec / (x.length / sampleRate) > 2)
    return fail('NO_FEASIBLE_MATCH', '时长比必须位于 [0.5,2.0]');
  if (!f0?.length || mask?.length !== f0.length || !f0.every(Number.isFinite) || (unit.transientMask && unit.transientMask.length !== f0.length))
    return fail('PITCH_TRACK_FAILED', '缺少对应的逐帧音高/掩码');
  for (let t = 0; t < f0.length; t++) if (mask[t]) {
    if (!(f0[t] >= 70 && f0[t] <= 1200)) return fail('PITCH_TRACK_FAILED', `第 ${t} 浊音帧基频无效`);
    const shift = 12 * Math.log2(targetHz / f0[t]);
    if (Math.abs(shift) > 12 + 1e-10) return fail('SHIFT_TOO_LARGE', `take=${unit.takeId},unit=${unit.index},frame=${t},shift=${shift.toFixed(3)}；需回溯换人`);
  }
  const hop = 256, length = Math.round(targetDurSec * sampleRate); // 秒 → 内部整数样本。
  const cleanF0 = Float32Array.from(f0, (f, i) => mask[i] ? f : 0);
  // 按音高曲线累积生成基音标记：不吸附到局部峰值，避免复杂波形上相位跳变导致重建失真。
  const marks = [];
  {
    let pos = 0;
    const step = Math.max(1, Math.round(sampleRate * 0.005));
    while (pos < x.length) {
      const t = Math.min(cleanF0.length - 1, Math.floor(pos / hop));
      const f = cleanF0[t];
      if (f >= 70 && f <= 1200) {
        const period = sampleRate / f;
        marks.push({ pos: Math.round(pos), period });
        pos += Math.max(2, Math.round(period));
      } else {
        pos += step;
      }
    }
  }
  const unvoiced = wsola(x, sampleRate, length), voiced = new Float32Array(length), norm = new Float32Array(length);
  let markIndex = 0;
  // 浮点相位累计防止每个周期取整造成音高系统误差；实际读写坐标都是整数。
  for (let phase = 0; phase < length && marks.length; phase += sampleRate / targetHz) {
    const pos = Math.round(phase), source = Math.round(pos * x.length / length);
    while (markIndex + 1 < marks.length && Math.abs(marks[markIndex + 1].pos - source) < Math.abs(marks[markIndex].pos - source)) markIndex++;
    const mark = marks[markIndex], half = Math.round(mark.period);
    for (let j = -half; j <= half; j++) {
      const d = pos + j, s = mark.pos + j;
      if (d < 0 || d >= length || s < 0 || s >= x.length) continue;
      const w = 0.5 + 0.5 * Math.cos(Math.PI * j / half);
      voiced[d] += x[s] * w; norm[d] += w;
    }
  }
  const state = new Uint8Array(length), prefix = new Float64Array(length + 1);
  const voicedMask = new Uint8Array(Math.ceil(length / hop)), transientMask = new Uint8Array(voicedMask.length);
  for (let i = 0; i < length; i++) {
    const t = Math.min(f0.length - 1, Math.floor(i * x.length / length / hop));
    state[i] = mask[t] && !unit.transientMask?.[t] ? 1 : 0; prefix[i + 1] = prefix[i] + state[i];
    voicedMask[Math.floor(i / hop)] = mask[t]; transientMask[Math.floor(i / hop)] = unit.transientMask?.[t] || 0;
  }
  const radius = Math.max(1, Math.round(0.015 * sampleRate / 2)); // 15ms 过渡总长 → 样本半径。
  const signal = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const a = Math.max(0, i - radius), b = Math.min(length, i + radius + 1);
    const mix = norm[i] > 1e-8 ? (prefix[b] - prefix[a]) / (b - a) : 0;
    signal[i] = mix * (norm[i] > 1e-8 ? voiced[i] / norm[i] : 0) + (1 - mix) * unvoiced[i];
  }
  return { ok: true, contractVersion: CONTRACT_VERSION, signal, voicedMask, transientMask };
}
