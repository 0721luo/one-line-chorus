// 职责：按核心段时间契约拼接已调音音节，混入铺底与节拍脉冲，并完成总线限幅。
// 核心段不做包络；所有淡入、淡出及相邻音节交叉淡化均限制在余量区。
import { softLimit, peak } from './voice/dsp.js';

const TAU = 2 * Math.PI;
const PRE_SEC = 0.01;
const POST_SEC = 0.02;

/** 读取带余量的干声，并核验核心段恰好等于目标时值。 */
function unpackStem(stem, noteIndex, coreLength, sampleRate) {
  const full = stem?.samples ?? stem?.signal;
  if (!(full instanceof Float32Array) || !full.every(Number.isFinite))
    throw new TypeError(`第 ${noteIndex} 音缺少有限的干声 samples`);
  const normalPre = Math.round(PRE_SEC * sampleRate);
  const normalPost = Math.round(POST_SEC * sampleRate);
  let pre = normalPre, post = normalPost, core;
  if (stem.coreSamples instanceof Float32Array) {
    // 兼容 renderSyllable 的直接返回值，余量边界以其实际整数样本为准。
    pre = stem.coreStartSample ?? normalPre;
    core = stem.coreSamples;
    const coreEnd = stem.coreEndSample ?? pre + core.length;
    post = full.length - coreEnd;
  } else {
    if (full.length !== normalPre + coreLength + normalPost)
      throw new RangeError(`第 ${noteIndex} 音 samples 必须包含 10ms 前置、核心段和 20ms 后置余量`);
    core = full.subarray(pre, pre + coreLength);
  }
  if (!Number.isInteger(pre) || !Number.isInteger(post) || pre < 0 || post < 0 ||
      pre + core.length + post !== full.length || core.length !== coreLength ||
      !core.every(Number.isFinite))
    throw new RangeError(`第 ${noteIndex} 音的核心长度或余量边界无效`);
  return { full, core, pre, post };
}

/** 建立逐音渲染行；score 的时间保留秒公式，内部定位使用整数样本。 */
function makeRows(placement, stems, song, sampleRate, length) {
  if (!Array.isArray(placement) || !Array.isArray(stems) || !Array.isArray(song?.notes))
    throw new TypeError('placement、stems 和 song.notes 必须是数组');
  if (!Number.isFinite(song.bpm) || song.bpm <= 0 ||
      !Number.isFinite(song.totalBeats) || song.totalBeats <= 0)
    throw new RangeError('song.bpm 和 song.totalBeats 必须为正数');
  const beatSec = 60 / song.bpm;
  const assignments = new Map(placement.map(p => [p?.noteIndex, p]));
  const rendered = new Map(stems.map(s => [s?.noteIndex, s]));
  if (assignments.size !== song.notes.length || rendered.size !== song.notes.length)
    throw new Error('placement/stems 必须按 noteIndex 完整且唯一地覆盖旋律');
  return song.notes.map((note, noteIndex) => {
    const p = assignments.get(noteIndex), stem = rendered.get(noteIndex);
    if (!p || !stem || !Number.isFinite(note?.startBeat) || !Number.isFinite(note?.durBeat) ||
        note.startBeat < 0 || note.durBeat <= 0 || note.startBeat + note.durBeat > song.totalBeats + 1e-9)
      throw new Error(`第 ${noteIndex} 音的分配、干声或时间无效`);
    const startSec = note.startBeat * beatSec, durSec = note.durBeat * beatSec;
    const coreStart = Math.round(startSec * sampleRate), coreLength = Math.round(durSec * sampleRate);
    if (coreLength < 1 || coreStart + coreLength > length)
      throw new RangeError(`第 ${noteIndex} 音核心段超出歌曲时间轴`);
    const data = unpackStem(stem, noteIndex, coreLength, sampleRate);
    return { ...data, noteIndex, takeId: p.takeId, startSec, durSec, coreStart,
      coreEnd: coreStart + coreLength, fullStart: coreStart - data.pre,
      fullEnd: coreStart + coreLength + data.post };
  });
}

/** 只在一个核心结束到下一个核心开始之间铺余量，避免余量侵入任何核心。 */
function addVoices(bus, rows, sampleRate, voiceGain) {
  const ordered = [...rows].sort((a, b) => a.coreStart - b.coreStart);
  for (let i = 1; i < ordered.length; i++)
    if (ordered[i - 1].coreEnd > ordered[i].coreStart) throw new Error('核心段不得重叠');
  const fadeIn = Math.max(1, Math.round(0.005 * sampleRate));
  const fadeOut = Math.max(1, Math.round(0.015 * sampleRate));
  const inGain = j => Math.min(1, j / fadeIn);
  const outGain = (j, post) => Math.min(1, (post - 1 - j) / fadeOut);
  for (let i = 0; i < ordered.length; i++) {
    const r = ordered[i], prev = ordered[i - 1], next = ordered[i + 1];
    for (let j = 0; j < r.core.length; j++) bus[r.coreStart + j] += r.core[j] * voiceGain;
    const preStart = Math.max(0, r.fullStart, prev?.coreEnd ?? 0);
    for (let at = preStart; at < r.coreStart; at++) {
      const j = at - r.fullStart;
      bus[at] += r.full[j] * voiceGain * inGain(j);
    }
    const postEnd = Math.min(bus.length, r.fullEnd, next?.coreStart ?? bus.length);
    for (let at = r.coreEnd; at < postEnd; at++) {
      const j = at - r.coreEnd;
      bus[at] += r.full[r.pre + r.core.length + j] * voiceGain * outGain(j, r.post);
    }
  }
  // 相交处重新写入互补权重，抵消上面两次单独叠加；权重和恒为 1。
  for (let i = 1; i < ordered.length; i++) {
    const left = ordered[i - 1], right = ordered[i];
    const from = Math.max(0, left.coreEnd, right.fullStart);
    const to = Math.min(bus.length, right.coreStart, left.fullEnd);
    const count = to - from;
    for (let j = 0; j < count; j++) {
      const at = from + j, t = (j + 1) / (count + 1);
      const lj = at - left.coreEnd, rj = at - right.fullStart;
      const a = left.full[left.pre + left.core.length + lj] * outGain(lj, left.post) * (1 - t);
      const b = right.full[rj] * inGain(rj) * t;
      bus[at] = (a + b) * voiceGain;
    }
  }
}

/** 加入慢起慢收三正弦铺底，并在每个整拍起点加入 55Hz 衰减脉冲。 */
function addAccompaniment(bus, song, sampleRate, droneGain, pulseGain) {
  const beatSec = 60 / song.bpm, durationSec = bus.length / sampleRate;
  for (let i = 0; i < bus.length; i++) {
    const t = i / sampleRate;
    const envelope = Math.max(0, Math.min(1, t / 0.6, (durationSec - t) / 0.8));
    bus[i] += droneGain * envelope * (0.60 * Math.sin(TAU * 110 * t) +
      0.30 * Math.sin(TAU * 164.81 * t) + 0.12 * Math.sin(TAU * 220 * t));
  }
  // 拍脉冲必须能单独关掉：早先它是无条件写入的，导致 droneGain:0 的"干声"对照里
  // 仍然带着每拍一次的 55Hz 冲击（实测 20–100Hz 能量占比 0.07% → 6.34%），
  // 验收指标等于在含鼓点的信号上测出来的。
  if (!(pulseGain > 0)) return;
  for (let beat = 0; beat < song.totalBeats; beat++) {
    const start = Math.round(beat * beatSec * sampleRate), count = Math.round(0.18 * sampleRate);
    for (let j = 0; j < count && start + j < bus.length; j++) {
      const t = j / sampleRate;
      bus[start + j] += pulseGain * Math.exp(-18 * t) * Math.sin(TAU * 55 * t);
    }
  }
}

/**
 * 渲染整首单声道歌曲。
 * @param {object} opts { sampleRate, droneGain=0.08, voiceGain=0.55, pulseGain }
 *   pulseGain 缺省跟随 droneGain：droneGain>0 时为 0.15，否则为 0（真正静音）。
 * @returns {{mix: Float32Array, score: Array<{noteIndex:number,takeId:*,startSec:number,durSec:number,gain:number}>}}
 */
export function renderSong(placement, stems, song, opts = {}) {
  const { sampleRate = 22050, droneGain = 0.08, voiceGain = 0.55 } = opts;
  const pulseGain = opts.pulseGain ?? (droneGain > 0 ? 0.15 : 0);
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 ||
      ![droneGain, voiceGain, pulseGain].every(v => Number.isFinite(v) && v >= 0))
    throw new RangeError('sampleRate 必须为正整数，增益必须为有限非负数');
  const length = Math.round((song?.totalBeats ?? 0) * 60 / (song?.bpm || 1) * sampleRate);
  const bus = new Float32Array(length), rows = makeRows(placement, stems, song, sampleRate, length);
  addVoices(bus, rows, sampleRate, voiceGain);
  addAccompaniment(bus, song, sampleRate, droneGain, pulseGain);
  const mix = softLimit(bus), p = peak(mix);
  if (p > 0) for (let i = 0; i < mix.length; i++) mix[i] *= 0.9 / p;
  const score = rows.map(r => ({ noteIndex: r.noteIndex, takeId: r.takeId,
    startSec: r.startSec, durSec: r.durSec, gain: voiceGain }));
  return { mix, score };
}
