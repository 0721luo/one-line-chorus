// 职责：按**给定的音符时间线**（来自原曲人声扒谱）把新的人声填进去，伴奏逐样本不动。
// 与 replace-vocal.mjs 的区别：这里不假设旋律模板、不估计速度，音符位置直接来自原曲人声，
// 所以节奏天然与原曲一致。
//
// 关键做法：
//  - 新音节的**元音起点**对齐到原曲音符的起点（辅音落在音符之前），否则实际音高会晚到；
//  - 拉长超过 1.2 倍时走延音（头尾自然速度 + 中间稳定段循环），不做整体变速；
//  - 峰值约束按逐样本求增益区间，取交集内最大的增益——伴奏不动，只降人声。

import { unitFeatures } from './analyze.mjs';
import { renderSyllable, tuneStem } from './tune.mjs';
import { collectSyllables, planUnits, chooseVocalOctave } from './replace-vocal.mjs';

const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

/**
 * 把过长的音节裁短到指定时长（保留起音与元音前段，砍掉尾部）。
 * 用于"目标音符比候选音节短"的情况——裁短元音尾部比整体压缩更自然，
 * 这样就不必把变速压到 0.8 倍以下。
 */
export function trimUnit(unit, maxDurSec, sampleRate) {
  const maxLen = Math.round(maxDurSec * sampleRate);
  const n = unit.samples.length;
  if (n <= maxLen) return unit;
  const ratio = maxLen / n;
  const frames = unit.voicedMask ? Math.max(2, Math.round(unit.voicedMask.length * ratio)) : 0;
  const f0Frames = unit.f0Frames ? unit.f0Frames.slice(0, frames) : unit.f0Frames;
  const voicedMask = unit.voicedMask ? unit.voicedMask.slice(0, frames) : unit.voicedMask;
  const vals = [];
  if (f0Frames && voicedMask) for (let i = 0; i < frames; i += 1) if (voicedMask[i] === 1 && f0Frames[i] > 0) vals.push(f0Frames[i]);
  vals.sort((a, b) => a - b);
  return {
    ...unit,
    samples: unit.samples.slice(0, maxLen),
    analysisSamples: unit.analysisSamples ? unit.analysisSamples.slice(0, maxLen) : unit.samples.slice(0, maxLen),
    f0Frames, voicedMask,
    transientMask: unit.transientMask ? unit.transientMask.slice(0, frames) : unit.transientMask,
    endSample: unit.startSample + maxLen,
    f0Median: vals.length ? vals[vals.length >> 1] : unit.f0Median,
    trimmed: true,
  };
}

/** 逐样本求"伴奏不动、只降人声"的最大安全增益：|accomp[i] + g·vocal[i]| ≤ limit 对所有 i 成立。 */
export function maxSafeGain(accomp, vocal, limit = 0.98) {
  let g = 1;
  const n = Math.min(accomp.length, vocal.length);
  for (let i = 0; i < n; i += 1) {
    const v = vocal[i];
    if (v === 0) continue;
    const bound = v > 0 ? (limit - accomp[i]) / v : (-limit - accomp[i]) / v;
    if (bound < g) g = bound;
    if (g <= 0) return 0;
  }
  return Math.max(0, Math.min(1, g));
}

/**
 * @param {object} cfg
 *   accompaniment: Float32Array（**不会被修改**）
 *   sampleRate
 *   notes: [{startSec, durSec, midi}] 扒谱得到的音符
 *   voice: Float32Array 人声源
 *   opts: { aligned, fill=0.95, vocalTargetDb, reverb, engine, ... }
 */
export function fillNotes(cfg) {
  const { accompaniment, sampleRate, notes, voice } = cfg;
  const opts = cfg.opts ?? {};
  const fill = opts.fill ?? 0.95;

  const { units, stats } = collectSyllables(voice, sampleRate, {
    ...opts,
    noteDurRange: [Math.min(...notes.map((n) => n.durSec * fill)), Math.max(...notes.map((n) => n.durSec * fill))],
    // 音符多时要多扫一些候选，否则候选池会比音符数还少
    maxCandidates: opts.maxCandidates ?? Math.max(600, notes.length * 4),
  });
  if (units.length < notes.length) {
    return { ok: false, code: 'NOT_ENOUGH_UNITS', message: `候选音节 ${units.length} 个，少于音符数 ${notes.length}` };
  }

  // 人声八度：扒谱得到的是原曲的绝对音高，人声源够不着时整体移八度
  const midis = notes.map((n) => n.midi);
  const oct = opts.vocalOctave !== undefined
    ? { octaveShift: opts.vocalOctave, coverage: midis.length }
    : chooseVocalOctave(midis, units, opts);
  const targets = notes.map((n) => ({ hz: midiToHz(n.midi + 12 * oct.octaveShift), durSec: n.durSec * fill }));

  let ranked = planUnits(targets, units, opts);
  let missing = ranked.filter((l) => !l.length).length;
  if (missing > 0) {
    const base = opts.maxShiftSemitones ?? 9;
    for (const limit of [base + 3, base + 6]) {
      const r = planUnits(targets, units, { ...opts, maxShiftSemitones: limit });
      const m = r.filter((l) => !l.length).length;
      if (m < missing) { ranked = r; missing = m; stats.relaxedShiftLimit = limit; }
      if (missing === 0) break;
    }
  }
  if (missing) return { ok: false, code: 'NO_FEASIBLE_UNIT', message: `${missing} 个音符找不到可行音节（候选 ${stats.candidates} 个）` };

  const vocal = new Float32Array(accompaniment.length);
  const usedSamples = [];
  const rows = [], errs = [];
  let retried = 0, skipped = 0;
  const pre = Math.round(0.01 * sampleRate);

  for (let k = 0; k < notes.length; k += 1) {
    const n = notes[k];
    const { hz, durSec } = targets[k];
    let done = null, tried = 0, lastErr = null;
    for (const unit of ranked[k]) {
      tried += 1;
      // 目标比音节短很多时，先裁短元音尾部（不变速），而不是整体压缩
      const srcDur = (unit.endSample - unit.startSample) / sampleRate;
      const use = durSec / srcDur < 0.8 ? trimUnit(unit, durSec / 0.8, sampleRate) : unit;
      const res = renderSyllable(use, hz, durSec, sampleRate, { engine: opts.engine ?? 'vocoder2' });
      if (res.ok === false) { lastErr = `${res.code} ${res.message}`; continue; }
      done = { unit, use, res };
      break;
    }
    if (!done) { skipped += 1; continue; } // 个别音符失败不阻塞整首，记入报告
    if (tried > 1) retried += 1;
    usedSamples.push(done.use.samples);

    // 元音起点对齐：新音节里第一段"非拷贝"（即重合成）的起点就是元音起点，
    // 要让它落在原曲音符的起点上——辅音自然落在音符之前。
    const tm = done.res.timeMap;
    const vowelOnset = tm && tm.length ? tm.find((g) => !g.copied)?.outStart ?? pre : pre;
    const at = Math.round(n.startSec * sampleRate) - vowelOnset;
    const sig = done.res.signal;
    for (let i = 0; i < sig.length; i += 1) {
      const d2 = at + i;
      if (d2 >= 0 && d2 < vocal.length) vocal[d2] += sig[i];
    }

    const measured = unitFeatures({ samples: done.res.coreSamples }, sampleRate).f0Median || 0;
    const e = measured > 0 ? 1200 * Math.log2(measured / hz) : NaN;
    if (Number.isFinite(e)) errs.push(Math.abs(e));
    const srcDur = (done.use.endSample - done.use.startSample) / sampleRate;
    rows.push({
      note: k, startSec: +n.startSec.toFixed(3), durSec: +durSec.toFixed(3), target: +hz.toFixed(1),
      srcF0: +done.use.f0Median.toFixed(1), shift: +(12 * Math.log2(hz / done.use.f0Median)).toFixed(1),
      srcDurSec: +srcDur.toFixed(3), stretch: +(durSec / srcDur).toFixed(2),
      trimmed: !!done.use.trimmed,
      vowelOnsetMs: +(vowelOnset / sampleRate * 1000).toFixed(1),
      errCents: Number.isFinite(e) ? +e.toFixed(1) : null, candidatesTried: tried,
      text: done.unit.text ?? null,
    });
  }

  // 人声后处理只作用于人声总线
  const vRms = Math.sqrt(vocal.reduce((s, v) => s + v * v, 0) / vocal.length) || 1e-9;
  const vGain = (10 ** ((opts.vocalTargetDb ?? -18) / 20)) / vRms;
  for (let i = 0; i < vocal.length; i += 1) vocal[i] *= vGain;
  const polished = tuneStem(vocal, sampleRate, { reverb: opts.reverb ?? true });
  const vOut = polished.ok ? polished.signal : vocal;
  const vocalBus = new Float32Array(accompaniment.length);
  for (let i = 0; i < Math.min(vOut.length, accompaniment.length); i += 1) vocalBus[i] = vOut[i];

  // 峰值约束：逐样本求最大安全增益，只降人声
  const limit = opts.peakLimit ?? 0.98;
  const g = maxSafeGain(accompaniment, vocalBus, limit);
  if (g < 1) for (let i = 0; i < vocalBus.length; i += 1) vocalBus[i] *= g;

  const mix = new Float32Array(accompaniment.length);
  for (let i = 0; i < accompaniment.length; i += 1) mix[i] = accompaniment[i] + vocalBus[i];

  let maxDiff = 0;
  for (let i = 0; i < accompaniment.length; i += 1) maxDiff = Math.max(maxDiff, Math.abs((mix[i] - vocalBus[i]) - accompaniment[i]));

  errs.sort((a, b) => a - b);
  const sustained = rows.filter((r) => r.stretch > 1.2).length;
  const overCompressed = rows.filter((r) => r.stretch < 0.8).length;
  const gap = Math.round(0.05 * sampleRate);
  const baseline = new Float32Array(usedSamples.reduce((s, x) => s + x.length + gap, 0));
  let bo = 0;
  for (const x of usedSamples) { baseline.set(x, bo); bo += x.length + gap; }

  return {
    ok: true, mix, vocalBus, accompaniment, baseline,
    report: {
      notes: notes.length, filled: rows.length, skipped, retried,
      voice: stats,
      vocalOctave: { shift: oct.octaveShift, coverage: oct.coverage },
      stretch: { inRange: rows.length - sustained - overCompressed, sustained, overCompressed, total: rows.length },
      peakGain: +g.toFixed(4),
      peak: +mix.reduce((m, v) => Math.max(m, Math.abs(v)), 0).toFixed(3),
      accompanimentMaxSampleDiff: maxDiff,
      pitch: errs.length ? { medianCents: +errs[errs.length >> 1].toFixed(2), maxCents: +errs.at(-1).toFixed(2), measured: errs.length } : null,
      rows,
    },
  };
}
