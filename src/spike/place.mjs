// 把每条分离出来的人声按「速度」排进时间槽，按「音高」占一行，铺在单音伴奏上。
// 这里只做一次静态编排（不进循环），先验证听感方向。

import { pitchTrack, medianFilter, f0Stats } from '../core/voice/pitch.js';
import { pitchMarks, psolaResynthesize } from '../core/voice/psola.js';
import { softLimit } from '../core/voice/dsp.js';

const TAU = Math.PI * 2;

/** 分析一条人声：中位音高、有声时长、音节数、语速（音节/秒）。 */
export function analyzeVoice(x, sampleRate) {
  const track = pitchTrack(x, sampleRate, { frame: 1024, hop: 256, band: [70, 4000] });
  const f0 = medianFilter(track.f0, 5);
  const stats = f0Stats(f0, track.voiced);
  let voiced = 0;
  for (let i = 0; i < f0.length; i += 1) if (f0[i] > 0) voiced += 1;
  const voicedDur = voiced * track.hopSec;

  // 能量包络（约 3ms 一帧）找峰，近似音节数
  const step = 64;
  const env = [];
  for (let i = 0; i < x.length; i += step) {
    let s = 0;
    const end = Math.min(x.length, i + step);
    for (let j = i; j < end; j += 1) s += x[j] * x[j];
    env.push(Math.sqrt(s / Math.max(1, end - i)));
  }
  let maxEnv = 1e-6;
  for (const v of env) if (v > maxEnv) maxEnv = v;
  let syllables = 0;
  let lastPeak = -999;
  const minGap = Math.round(0.07 / (step / sampleRate)); // 至少 70ms 间隔
  for (let i = 1; i < env.length - 1; i += 1) {
    if (env[i] / maxEnv < 0.25) continue;
    if (env[i] >= env[i - 1] && env[i] > env[i + 1] && i - lastPeak >= minGap) {
      syllables += 1;
      lastPeak = i;
    }
  }
  return {
    medianF0: stats.median,
    minF0: stats.min,
    maxF0: stats.max,
    voicedDur,
    totalDur: x.length / sampleRate,
    syllables,
    rate: voicedDur > 0.15 ? syllables / voicedDur : 0,
    f0,
    track,
  };
}

/**
 * 编排 + 混音。
 * voices: [{ signal, marks, noteHz, slotBeat, durSec }]
 * 返回 { mix, score, loopSec }
 */
export function renderArrangement(voices, sampleRate, {
  bpm = 90, bars = 2, droneGain = 0.10, voiceGain = 0.55,
} = {}) {
  const beat = 60 / bpm;
  const len = Math.round(bars * 4 * beat * sampleRate);
  const out = new Float32Array(len);
  const barSec = len / sampleRate;

  // 单音铺底：A2 + E3 + A3，慢起慢收
  for (let i = 0; i < len; i += 1) {
    const t = i / sampleRate;
    const env = Math.min(1, t / 0.6) * Math.min(1, (barSec - t) / 0.8);
    out[i] += droneGain * env * (
      0.60 * Math.sin(TAU * 110.00 * t) +
      0.30 * Math.sin(TAU * 164.81 * t) +
      0.12 * Math.sin(TAU * 220.00 * t)
    );
  }
  // 每拍一个低频脉冲
  for (let b = 0; b < bars * 4; b += 1) {
    const start = Math.round(b * beat * sampleRate);
    const dur = Math.round(0.18 * sampleRate);
    for (let i = 0; i < dur && start + i < len; i += 1) {
      const t = i / sampleRate;
      out[start + i] += 0.15 * Math.exp(-t * 18) * Math.sin(TAU * 55 * t);
    }
  }

  const score = [];
  voices.forEach((v, i) => {
    const start = Math.round(v.slotBeat * beat * sampleRate);
    const srcDur = v.signal.length / sampleRate;
    const { signal, warnings } = psolaResynthesize(v.signal, v.marks, sampleRate, {
      outDurSec: v.durSec,
      outF0: () => v.noteHz,
      srcTime: (tOut) => tOut * (srcDur / v.durSec),
    });
    for (let j = 0; j < signal.length && start + j < len; j += 1) {
      out[start + j] += signal[j] * voiceGain;
    }
    score.push({
      index: i,
      noteHz: +v.noteHz.toFixed(2),
      slotBeat: v.slotBeat,
      startSec: +(v.slotBeat * beat).toFixed(2),
      durSec: +v.durSec.toFixed(2),
      srcDurSec: +srcDur.toFixed(2),
      shiftSemitones: +(12 * Math.log2(v.noteHz / Math.max(1, 220))).toFixed(1),
      warnings,
    });
  });

  return { mix: normalize(softLimit(out)), score, loopSec: +(len / sampleRate).toFixed(2) };
}

/** 归一到固定峰值，保证不同编排之间可比较。 */
function normalize(x, target = 0.9) {
  let p = 0;
  for (let i = 0; i < x.length; i += 1) { const a = Math.abs(x[i]); if (a > p) p = a; }
  if (p < 1e-9) return x;
  const g = target / p;
  for (let i = 0; i < x.length; i += 1) x[i] *= g;
  return x;
}

/** 给一条人声打基音标记，供 PSOLA 使用。 */
export function marksFor(signal, sampleRate) {
  const track = pitchTrack(signal, sampleRate, { frame: 1024, hop: 256, band: [70, 4000] });
  track.f0 = medianFilter(track.f0, 5);
  return pitchMarks(signal, sampleRate, track);
}
