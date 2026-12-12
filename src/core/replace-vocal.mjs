// 职责：通用的人声替换——保留原曲伴奏（逐样本不动），只把人声按对齐后的时间叠上去。
//
// 三个通用步骤，都与具体曲目无关：
//   1. alignMelody  ：用谱通量起音包络估计伴奏的速度与相位，把旋律的音符边界对到伴奏上；
//   2. detectKey    ：用色度图估计伴奏的调（多声部乐器下基频不可靠，色度更稳）；
//   3. replaceVocal ：从人声源里按"目标音高 + 目标时值"挑可行音节，渲染成人声总线，
//                     再与**原样保留**的伴奏求和。
//
// 旋律以数据形式传入（见 src/spike/melodies/*.json），不写死在代码里。

import { stft } from './voice/dsp.js';
// safeVocalGain 与 fill-notes.mjs 共用同一份实现：两个入口的"只降人声、不动伴奏"必须是同一套逻辑。
import { safeVocalGain } from './voice/levels.mjs';
import { unitFeatures } from './analyze.mjs';
import { renderSyllable, tuneStem } from './tune.mjs';
import { denoise } from './voice/denoise.mjs';
import { separate } from './voice/separate.mjs';
import { unitsFromAlignment } from './aligner.mjs';
import { pitchTrack, medianFilter } from './voice/pitch.js';
import fs from 'node:fs';
import v8 from 'node:v8';

const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);
const DEFAULT = { frame: 1024, hop: 256 };

// ---------------------------------------------------------------- 起音包络

/**
 * 谱通量起音包络（归一化到 0..1）。
 * @returns {{flux: Float64Array, frameSec: number}}
 */
export function onsetEnvelope(x, sampleRate, opts = {}) {
  const { frame, hop } = { ...DEFAULT, ...opts };
  const st = stft(x, { frame, hop });
  const flux = new Float64Array(st.frames.length);
  for (let t = 1; t < st.frames.length; t += 1) {
    const a = st.frames[t], b = st.frames[t - 1];
    let f = 0;
    for (let k = 1; k < frame / 2; k += 1) {
      const d = Math.hypot(a.re[k], a.im[k]) - Math.hypot(b.re[k], b.im[k]);
      if (d > 0) f += d;
    }
    flux[t] = f;
  }
  const m = Math.max(...flux) || 1;
  for (let t = 0; t < flux.length; t += 1) flux[t] /= m;
  return { flux, frameSec: hop / sampleRate };
}

/**
 * 估计伴奏"演奏一遍旋律"的时长（秒）。
 * 伴奏若循环演奏同一首曲子，色度序列会在"一遍的时长"处自相似最高。
 * 这是速度先验的来源——只看边界起音强度会在半速/倍速之间摇摆
 * （实测：对齐到 60 BPM 而实际是 135 BPM，人声会慢 2.3 倍，节奏听起来完全不对）。
 * @returns {{periodSec:number, similarity:number}}
 */
export function estimatePassPeriod(track, sampleRate, opts = {}) {
  const frame = 4096, hop = 2048;
  const st = stft(track, { frame, hop });
  const seq = st.frames.map(({ re, im }) => {
    const c = new Float64Array(12);
    for (let k = 1; k < frame / 2; k += 1) {
      const hz = (k * sampleRate) / frame;
      if (hz < 100 || hz > 2000) continue;
      c[((Math.round(69 + 12 * Math.log2(hz / 440)) % 12) + 12) % 12] += re[k] * re[k] + im[k] * im[k];
    }
    const s = c.reduce((p, v) => p + v, 0) || 1;
    for (let i = 0; i < 12; i += 1) c[i] /= s;
    return c;
  });
  const hopSec = hop / sampleRate;
  const simAt = (lagFrames) => {
    let s = 0, n = 0;
    for (let i = 0; i + lagFrames < seq.length; i += 1) {
      const a = seq[i], b = seq[i + lagFrames];
      let dot = 0, na = 0, nb = 0;
      for (let k = 0; k < 12; k += 1) { dot += a[k] * b[k]; na += a[k] * a[k]; nb += b[k] * b[k]; }
      s += dot / Math.sqrt(na * nb + 1e-30); n += 1;
    }
    return n ? s / n : 0;
  };
  const minSec = opts.minSec ?? 6, maxSec = opts.maxSec ?? Math.min(40, (track.length / sampleRate) * 0.6);
  const cands = [];
  for (let lagSec = minSec; lagSec <= maxSec; lagSec += 0.25) {
    cands.push({ periodSec: lagSec, similarity: simAt(Math.round(lagSec / hopSec)) });
  }
  if (!cands.length) return { periodSec: 0, similarity: 0 };
  const peak = Math.max(...cands.map((c) => c.similarity));
  // 取"相似度达到峰值 90% 的**最小**滞后"——否则容易选到 2 倍、2.5 倍周期，
  // 那样算出来的速度会偏慢（实测：选到 35.5s 周期得到 60 BPM，而 14s 周期对应 154 BPM）。
  const ratio = opts.periodPeakRatio ?? 0.9;
  const chosen = cands.find((c) => c.similarity >= peak * ratio) ?? cands[0];
  return { periodSec: chosen.periodSec, similarity: chosen.similarity, peakSimilarity: peak, candidates: cands.length };
}

// ---------------------------------------------------------------- 旋律对齐

/**
 * 把旋律的音符边界对齐到伴奏上。
 * 伴奏本身在演奏同一首曲子，所以它的起音点就是音符边界：
 * 先用"期望边界处的起音强度"在 (速度, 相位) 上做网格搜索，再局部精修。
 *
 * @param {Float32Array} track 伴奏（单声道）
 * @param {number} sampleRate
 * @param {{degrees: number[][]}} melody 每音 [相对主音的半音数, 拍数]
 * @param {object} opts { bpmMin, bpmMax, bpmStep, phaseStep, minTotalSec, maxTotalSec }
 * @returns {{bpm, phaseSec, beatSec, score, timeline, totalBeats}}
 */
export function alignMelody(track, sampleRate, melody, opts = {}) {
  const bpmMin = opts.bpmMin ?? 40, bpmMax = opts.bpmMax ?? 180, bpmStep = opts.bpmStep ?? 0.5;
  const phaseStep = opts.phaseStep ?? 0.01;
  const totalBeats = melody.degrees.reduce((s, d) => s + d[1], 0);
  const durSec = track.length / sampleRate;
  const minTotal = opts.minTotalSec ?? Math.min(12, durSec * 0.4);
  const maxTotal = opts.maxTotalSec ?? durSec - 0.3;

  const { flux, frameSec } = onsetEnvelope(track, sampleRate, opts);
  const scoreAt = (bpm, phaseSec) => {
    const beatSec = 60 / bpm;
    let s = 0, n = 0, beat = 0;
    for (const [, beats] of melody.degrees) {
      const fi = Math.round((phaseSec + beat * beatSec) / frameSec);
      let m = 0;
      for (let d = -1; d <= 1; d += 1) { const v = flux[fi + d] ?? 0; if (v > m) m = v; }
      s += m; n += 1;
      beat += beats;
    }
    return n ? s / n : 0;
  };

  let best = null;
  for (let bpm = bpmMin; bpm <= bpmMax; bpm += bpmStep) {
    const beatSec = 60 / bpm;
    const total = totalBeats * beatSec;
    if (total < minTotal || total > maxTotal) continue;
    for (let ph = 0; ph < beatSec; ph += phaseStep) {
      const s = scoreAt(bpm, ph);
      if (!best || s > best.score) best = { bpm, phaseSec: ph, score: s };
    }
  }
  if (!best) return null;
  for (let db = -1; db <= 1; db += bpmStep / 10) {
    for (let dp = -3 * phaseStep; dp <= 3 * phaseStep; dp += phaseStep / 2) {
      const bpm = best.bpm + db, ph = best.phaseSec + dp;
      if (bpm < bpmMin || ph < 0) continue;
      const s = scoreAt(bpm, ph);
      if (s > best.score) best = { bpm, phaseSec: ph, score: s };
    }
  }

  const beatSec = 60 / best.bpm;
  const timeline = [];
  let beat = 0;
  melody.degrees.forEach(([semi, beats], k) => {
    timeline.push({ note: k, semi, beats, startSec: best.phaseSec + beat * beatSec, durSec: beats * beatSec });
    beat += beats;
  });
  return { bpm: best.bpm, phaseSec: best.phaseSec, beatSec, score: best.score, timeline, totalBeats };
}

/** 边界命中起音峰的比例——用来判断对齐是否可信（而不是只看平均通量）。 */
export function alignmentHitRate(track, sampleRate, alignment, opts = {}) {
  const { flux, frameSec } = onsetEnvelope(track, sampleRate, opts);
  const thr = opts.peakThreshold ?? 0.15;
  const win = opts.windowFrames ?? 4;
  let hit = 0;
  for (const t of alignment.timeline) {
    const fi = Math.round(t.startSec / frameSec);
    for (let d = -win; d <= win; d += 1) {
      const i = fi + d;
      if (i > 0 && i + 1 < flux.length && flux[i] > thr && flux[i] >= flux[i - 1] && flux[i] > flux[i + 1]) { hit += 1; break; }
    }
  }
  const mean = flux.reduce((a, b) => a + b, 0) / Math.max(1, flux.length);
  return { hit, total: alignment.timeline.length, rate: hit / alignment.timeline.length, boundaryFlux: alignment.score, trackMeanFlux: mean };
}

// ---------------------------------------------------------------- 调性估计

/** 色度图（12 类音级能量占比），只取 100~2000Hz。 */
export function chromaOf(x, sampleRate, a, b) {
  const frame = 2048;
  const st = stft(x.subarray(Math.max(0, a), Math.min(x.length, b)), { frame, hop: 1024 });
  const c = new Float64Array(12);
  for (const { re, im } of st.frames) {
    for (let k = 1; k < frame / 2; k += 1) {
      const hz = (k * sampleRate) / frame;
      if (hz < 100 || hz > 2000) continue;
      const midi = 69 + 12 * Math.log2(hz / 440);
      c[((Math.round(midi) % 12) + 12) % 12] += re[k] * re[k] + im[k] * im[k];
    }
  }
  const s = c.reduce((p, v) => p + v, 0) || 1;
  for (let i = 0; i < 12; i += 1) c[i] /= s;
  return c;
}

/**
 * 估计伴奏的调性（Krumhansl-Schmuckler 音级轮廓相关）。
 * 不要求伴奏演奏旋律——伴奏可能只是和弦铺底，这时"旋律对齐"没有意义，
 * 调性只能从整体音级分布判断。
 * @returns {{tonicPc:number, mode:'major'|'minor', score:number, secondBest:number}}
 */
export function detectKey(track, sampleRate, opts = {}) {
  const frame = 4096;
  const st = stft(track, { frame, hop: 2048 });
  const c = new Float64Array(12);
  for (const { re, im } of st.frames) {
    for (let k = 1; k < frame / 2; k += 1) {
      const hz = (k * sampleRate) / frame;
      if (hz < 80 || hz > 2000) continue;
      c[((Math.round(69 + 12 * Math.log2(hz / 440)) % 12) + 12) % 12] += re[k] * re[k] + im[k] * im[k];
    }
  }
  const s = c.reduce((p, v) => p + v, 0) || 1;
  for (let i = 0; i < 12; i += 1) c[i] /= s;

  // Krumhansl-Schmuckler 轮廓
  const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const corr = (a, b) => {
    const n = a.length;
    const ma = a.reduce((p, v) => p + v, 0) / n, mb = b.reduce((p, v) => p + v, 0) / n;
    let sab = 0, sa = 0, sb = 0;
    for (let i = 0; i < n; i += 1) { const dx = a[i] - ma, dy = b[i] - mb; sab += dx * dy; sa += dx * dx; sb += dy * dy; }
    return sab / Math.sqrt(sa * sb + 1e-30);
  };
  let best = null;
  const all = [];
  for (let tonic = 0; tonic < 12; tonic += 1) {
    for (const [mode, prof] of [['major', MAJOR], ['minor', MINOR]]) {
      const rotated = Array.from({ length: 12 }, (_, i) => prof[(i - tonic + 12) % 12]);
      const r = corr(Array.from(c), rotated);
      all.push({ tonicPc: tonic, mode, score: r });
      if (!best || r > best.score) best = { tonicPc: tonic, mode, score: r };
    }
  }
  all.sort((a, b) => b.score - a.score);
  return { ...best, secondBest: all[1]?.score ?? -1, chroma: Array.from(c) };
}

/**
 * 选择人声八度：让旋律的目标音域尽量落在人声源能唱的范围内。
 *
 * 关键教训：**覆盖率高的八度不一定好听**。之前只按"能被某个候选覆盖的音数"打分，
 * 选了移 -1 个八度（覆盖 113/114），但复制率高达 59/112——因为目标整体下沉后，
 * 可行候选集中在少数高 f0 的音节上，同一个片段被反复复用。
 * 而移 0 个八度覆盖 112/114（略低），复制率只有 12/113。
 * 所以这里按**模拟复用压力**打分：用贪心模拟"每个片段最多用 maxReuse 次"，
 * 统计能无复用填满多少个位置，取填得最多的八度。
 *
 * @returns {{octaveShift:number, coverage:number, freshFill:number, reuse:number}}
 */
export function chooseVocalOctave(targetsMidi, units, opts = {}) {
  const maxShift = opts.maxShiftSemitones ?? 9;
  const maxReuse = opts.maxReusePerSpan ?? 2;
  const sMin = opts.stretchMin ?? 0.3, sMax = opts.stretchMax ?? 4;
  const durs = opts.durations; // 与 targetsMidi 等长的目标时长（用于伸缩可行性）
  const f0s = units.map((u) => u.f0Median).filter((v) => v > 0);
  if (!f0s.length) return { octaveShift: 0, coverage: 0, freshFill: 0, reuse: 0 };

  let best = null;
  for (let oct = -2; oct <= 2; oct += 1) {
    // 每个目标可行的候选序号
    const feasible = targetsMidi.map((m, i) => {
      const hz = midiToHz(m + 12 * oct);
      const dur = durs?.[i];
      const idx = [];
      for (let k = 0; k < units.length; k += 1) {
        const u = units[k];
        if (!(u.f0Median > 0)) continue;
        if (Math.abs(12 * Math.log2(hz / u.f0Median)) > maxShift) continue;
        if (dur !== undefined) {
          const st = dur / ((u.endSample - u.startSample) / sampleRateOf(u));
          if (!(st >= sMin && st <= sMax)) continue;
        }
        idx.push(k);
      }
      return idx;
    });
    const coverage = feasible.filter((f) => f.length).length;

    // 贪心模拟：按可行候选数从少到多分配，每个片段最多用 maxReuse 次
    const use = new Int32Array(units.length);
    const order = feasible.map((f, i) => ({ i, n: f.length })).filter((o) => o.n > 0).sort((a, b) => a.n - b.n);
    let fresh = 0;
    for (const { i } of order) {
      const pick = feasible[i].find((k) => use[k] < maxReuse);
      if (pick !== undefined) { use[pick] += 1; fresh += 1; }
    }
    const reuse = coverage - fresh;
    // 先看能不能填满（fresh 越大越好），再看覆盖率，最后看复用少
    const val = fresh * 1000 + coverage * 10 - reuse;
    if (!best || val > best.val) best = { octaveShift: oct, coverage, freshFill: fresh, reuse, val };
  }
  const { val, ...rest } = best;
  return rest;
}

// ---------------------------------------------------------------- 人声源

/**
 * 人声源的降噪 + 分离结果缓存。
 * 这一步是整条管线最慢的环节（14 分钟素材要十几分钟），重复生成不同旋律/伴奏时
 * 人声源往往不变——缓存后可以直接跳过。
 * @param {Float32Array} voice
 * @param {number} sampleRate
 * @param {string} cacheKey 源标识（含路径与参数），不同参数不要共用
 * @returns {{src: Float32Array, analysis: Float32Array, stats: object, cached: boolean}}
 */
export function processedVoice(voice, sampleRate, cacheKey, opts = {}) {
  const dir = opts.cacheDir ?? '.cache';
  const file = cacheKey ? `${dir}/voice-${hashKey(cacheKey)}.bin` : null;
  // 需要 presence 曲线（启发式切分要用）时不能读缓存：
  // 缓存里只存了 src/analysis，没有 presence，读出来会让启发式路径直接报"不可用"。
  if (file && !opts.noCache && !opts.needPresence) {
    try {
      const buf = fs.readFileSync(file);
      const headLen = buf.readUInt32LE(0);
      const head = JSON.parse(buf.subarray(4, 4 + headLen).toString('utf8'));
      if (head.sampleRate === sampleRate && head.length === voice.length) {
        const body = buf.subarray(4 + headLen);
        const n = voice.length;
        const src = new Float32Array(body.buffer.slice(body.byteOffset, body.byteOffset + n * 4));
        const analysis = new Float32Array(body.buffer.slice(body.byteOffset + n * 4, body.byteOffset + n * 8));
        return { src, analysis, stats: head.stats, cached: true };
      }
    } catch { /* 缓存缺失或损坏，重算 */ }
  }

  const d = denoise(voice, sampleRate, { mode: 'full' });
  if (d.ok === false) return { src: null, analysis: null, stats: { error: d.message }, cached: false };
  const sp = separate(d.signal, sampleRate, { mode: 'auto' });
  if (sp.ok === false) return { src: null, analysis: null, stats: { error: sp.message }, cached: false };
  const src = sp.signal, analysis = sp.analysis ?? d.signal;
  // 注意：presence 数组很大，不能放进 stats（会被写进报告 JSON），
  // 但必须作为**独立字段**返回——启发式回退要靠它定位活跃段。
  const stats = { denoiseNsrDb: d.stats.globalNsrDb, separateStrength: sp.stats.strength, presenceHopSec: d.stats.presenceHopSec };

  if (file) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const head = Buffer.from(JSON.stringify({ sampleRate, length: voice.length, stats }), 'utf8');
      const len = Buffer.alloc(4);
      len.writeUInt32LE(head.length, 0);
      const body = Buffer.concat([Buffer.from(src.buffer, src.byteOffset, src.length * 4), Buffer.from(analysis.buffer, analysis.byteOffset, analysis.length * 4)]);
      fs.writeFileSync(file, Buffer.concat([len, head, body]));
    } catch { /* 缓存写失败不影响主流程 */ }
  }
  return { src, analysis, stats, presence: d.presence, cached: false };
}

function hashKey(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

/**
 * 候选音节池的落盘缓存。
 * 扫描（逐跨度做完整的 unitFeatures）是整条流水线最慢的一步——4 个音源 88 秒，
 * 其中 88.4s 花在候选扫描上。同一批人声源反复生成不同参数时，这一步的结果可以复用。
 * 用 v8.serialize 存，能直接保留 Float32Array / Uint8Array，不用手写二进制布局。
 */
function loadUnitCache(key) {
  try {
    const buf = fs.readFileSync(key);
    const obj = v8.deserialize(buf);
    return Array.isArray(obj?.units) ? obj.units : null;
  } catch { return null; }
}

function saveUnitCache(key, units) {
  try {
    fs.mkdirSync('.cache', { recursive: true });
    fs.writeFileSync(key, v8.serialize({ units }));
  } catch { /* 缓存写失败不影响主流程 */ }
}

/**
 * 从人声源里收集候选音节：降噪 → 分离 → 语音存在概率定位活跃段 → 段内按多档时长切分。
 * 若提供 `opts.aligned`（强制对齐结果），改用**真实字边界**构造候选，边界更准。
 * @returns {{units: object[], stats: object}}
 */
export function collectSyllables(voice, sampleRate, opts = {}) {
  const sylSecs = opts.syllableSecs ?? [0.5, 0.85, 1.3];
  const minVoiced = opts.minVoicedRatio ?? 0.45;
  const f0Range = opts.f0Range ?? [80, 450];

  const t0 = Date.now();
  // 没有强制对齐结果时走启发式切分，那条路径要 presence 曲线，
  // 而缓存里没有它——所以这种情况必须绕过缓存重算。
  const needPresence = !(opts.aligned && Array.isArray(opts.aligned.units) && opts.aligned.units.length);
  const pv = processedVoice(voice, sampleRate, opts.cacheKey, { ...opts, needPresence });
  if (!pv.src) return { units: [], stats: pv.stats };
  const src = pv.src, analysis = pv.analysis;
  const prepMs = Date.now() - t0;
  // 缓存里的 stats 可能带着 presence 数组，不要把它带进最终报告，
  // 但**必须在删掉之前留一份**——下面的启发式回退要用它定位活跃段。
  // 早先这里直接 delete 了，回退分支读的 `d` 又根本不存在，
  // 于是"没有强制对齐结果"时一走到这条路径就抛 ReferenceError（整个入口不可用）。
  const presence = pv.presence ?? pv.stats?.presence ?? null;
  const presenceHopSec = pv.stats?.presenceHopSec ?? 0.0058;
  const baseStats = { ...pv.stats };
  delete baseStats.presence;

  const accept = (sa, sb) => {
    if (sb - sa < 0.08 * sampleRate || sb > src.length || sa < 0) return null;
    const x = src.slice(sa, sb);
    const u = unitFeatures({ samples: x }, sampleRate);
    if (u.ok === false) return null;
    const vr = u.voicedMask.reduce((p, c) => p + c, 0) / Math.max(1, u.voicedMask.length);
    if (vr < minVoiced || !(u.f0Median >= f0Range[0] && u.f0Median <= f0Range[1])) return null;
    let unstable = 0, voiced = 0;
    for (let j = 0; j < u.f0Frames.length; j += 1) {
      if (u.voicedMask[j] !== 1 || !(u.f0Frames[j] > 0)) continue;
      voiced += 1;
      if (Math.abs(12 * Math.log2(u.f0Frames[j] / u.f0Median)) > 3) unstable += 1;
    }
    return { ...u, startSample: sa, endSample: sb, samples: x, analysisSamples: analysis.slice(sa, sb), vr, unstable: voiced ? unstable / voiced : 1 };
  };

  /**
   * 粗筛：只用一个轻量的基频/浊音估计（帧移放大 4 倍），把明显不可用的跨度先丢掉，
   * 剩下的才做完整的 unitFeatures。完整分析每个跨度约 0.45s，1500 个就是 11 分钟——
   * 粗筛后只剩几百个。
   */
  const quickReject = (sa, sb) => {
    if (sb - sa < 0.08 * sampleRate || sb > src.length || sa < 0) return true;
    const x = src.subarray(sa, sb);
    const tr = pitchTrack(x, sampleRate, { frame: 1024, hop: 1024, band: [f0Range[0], f0Range[1]] });
    const f0 = medianFilter(tr.f0, 3);
    let voiced = 0;
    const vals = [];
    for (let i = 0; i < f0.length; i += 1) if (f0[i] > 0) { voiced += 1; vals.push(f0[i]); }
    if (vals.length / Math.max(1, f0.length) < minVoiced) return true;
    vals.sort((a, b) => a - b);
    const med = vals[vals.length >> 1];
    return !(med >= f0Range[0] && med <= f0Range[1]);
  };

  const units = [];
  const stats = { ...baseStats, prepMs, prepCached: pv.cached };

  // 优先用强制对齐的真实字边界
  if (opts.aligned && Array.isArray(opts.aligned.units) && opts.aligned.units.length) {
    const t1 = Date.now();
    // 跨度时长必须落在"某个音符时值 / 伸缩上限 ~ 某个音符时值 / 伸缩下限"之内，
    // 否则这个跨度用不上，直接不分析——扫描是整条管线最大的瓶颈。
    const stretchMin = opts.stretchMin ?? 0.3, stretchMax = opts.stretchMax ?? 12;
    const nd = opts.noteDurRange;
    const spanMin = nd ? Math.min(...nd) / stretchMax : (opts.spanMinDurSec ?? 0.06);
    // 跨度时长上限还要再压一刀：按 noteDur/stretchMin 算，长音会推出几秒的跨度，
    // 而每个跨度都要跑完整的单元分析。超过 1.5s 的音节本来就该靠"延音"承担，
    // 不必真的去扫那么长的源片段（实测不设上限时扫描从 25s 涨到 123s）。
    const spanMaxRaw = nd ? Math.max(...nd) / stretchMin : (opts.spanMaxDurSec ?? 3.5);
    const spanMax = Math.min(spanMaxRaw, opts.spanMaxCapSec ?? 1.5);
    const spans = unitsFromAlignment(opts.aligned, {
      maxGroup: opts.maxGroup ?? 12,
      minDurSec: Math.max(0.05, spanMin),
      maxDurSec: spanMax,
      stride: opts.spanStride ?? 1,
      maxCandidates: opts.maxCandidates ?? 600,
    });
    // 扫描结果按"音源+跨度范围+候选上限"缓存：同批音源反复调参时能跳过最慢的一步。
    //
    // 键里必须含**跨度内容指纹**，不能只放 spans.length：前两首的 spans 都被 maxCandidates
    // 截到同一个数量、时长范围又相同，于是第二首直接命中第一首的单元集
    // （实测两首候选数都是 496+697+466+524，第二首本该不同——这是跨曲污染）。
    const spanFp = (() => {
      let h = 2166136261;
      const s = `${opts.aligned?.text ?? ''}|${opts.aligned?.units?.length ?? 0}|${spans[0]?.start?.toFixed(3) ?? ''}|${spans.at(-1)?.end?.toFixed(3) ?? ''}|${spans.length}`;
      for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
      return (h >>> 0).toString(16);
    })();
    const cacheKey = opts.cacheKey
      ? `.cache/units-${hashKey(`${opts.cacheKey}|${sampleRate}|${spanMin.toFixed(2)}|${spanMax.toFixed(2)}|${spans.length}|${spanFp}|${opts.maxCandidates ?? 600}|${minVoiced}`)}.bin`
      : null;
    if (cacheKey && !opts.noCache) {
      const hit = loadUnitCache(cacheKey);
      if (hit) {
        stats.source = 'forced-alignment';
        stats.alignedChars = opts.aligned.units.length;
        stats.spans = spans.length;
        stats.candidates = hit.length;
        stats.scanMs = Date.now() - t1;
        stats.scanCached = true;
        return { units: hit, stats };
      }
    }
    let rejected = 0;
    for (const s of spans) {
      const sa = Math.round(s.start * sampleRate), sb = Math.round(s.end * sampleRate);
      if (opts.quickScreen !== false && quickReject(sa, sb)) { rejected += 1; continue; }
      const u = accept(sa, sb);
      if (u) units.push({ ...u, text: s.text, chars: s.chars });
    }
    stats.source = 'forced-alignment';
    stats.alignedChars = opts.aligned.units.length;
    stats.spans = spans.length;
    stats.quickRejected = rejected;
    stats.candidates = units.length;
    stats.scanMs = Date.now() - t1;
    if (cacheKey && !opts.noCache && units.length) saveUnitCache(cacheKey, units);
    return { units, stats };
  }

  // 回退：语音存在概率定位活跃段 + 多档固定时长切分
  if (!presence || !presence.length) {
    // 没有 presence 曲线就切不出活跃段——明确返回空，而不是带着未定义变量继续跑。
    stats.source = 'heuristic';
    stats.regions = 0;
    stats.candidates = 0;
    stats.unavailable = '缺少语音存在概率曲线（presence），无法做启发式切分';
    return { units, stats };
  }
  const hopSec = presenceHopSec, pres = presence;
  const regions = [];
  let start = -1;
  const minRegion = opts.minRegionSec ?? 0.5;
  for (let i = 0; i < pres.length; i += 1) {
    if (pres[i] > 0.5) { if (start < 0) start = i; }
    else if (start >= 0) { if ((i - start) * hopSec >= minRegion) regions.push([start * hopSec, i * hopSec]); start = -1; }
  }
  if (start >= 0 && (pres.length - start) * hopSec >= minRegion) regions.push([start * hopSec, pres.length * hopSec]);

  for (const sylSec of sylSecs) {
    for (const [a, b] of regions) {
      const dur = b - a, n = Math.max(1, Math.round(dur / sylSec));
      for (let i = 0; i < n; i += 1) {
        const u = accept(Math.round((a + (dur * i) / n) * sampleRate), Math.round((a + (dur * (i + 1)) / n) * sampleRate));
        if (u) units.push(u);
      }
    }
  }
  stats.source = 'heuristic';
  stats.regions = regions.length;
  stats.candidates = units.length;
  return { units, stats };
}

/**
 * 为每个目标音挑候选音节：约束 |移调| ≤ maxShift、伸缩比 ∈ [stretchMin, stretchMax]，
 * 按"稳定性得分 − 移调代价"排序，每个音保留 keep 个候选供渲染时重试。
 * @param {{hz:number, durSec:number}[]} targets
 * @returns {object[][]} 每音的候选列表（按优劣排序）
 */
export function planUnits(targets, units, opts = {}) {
  const maxShift = opts.maxShiftSemitones ?? 9;
  // 唱歌时一个音节本来就要拖长（长音可达 2 拍），合成器上限是 12。
  const sMin = opts.stretchMin ?? 0.3, sMax = opts.stretchMax ?? 4;
  // 每个位置保留多少个候选供渲染时重试。太少会让去重后列表变空、
  // 迫使同一段源音频被反复复用（实测 keep=5 时 112 个位置只用到 71 个不同片段）。
  const keep = opts.keep ?? 128;
  const shiftCost = opts.shiftCost ?? 0.08;
  // 一个音应当只唱一个字。多字组合虽然能满足时长，但听感上是一个音里塞了好几个音节，
  // 吐字会糊（实测字错误率 86.8%）——所以给多字单位加惩罚，能用单字就不用组合。
  const multiCharCost = opts.multiCharCost ?? 0.6;
  // 尽量不要把导入的人声变速超过 0.8~1.2 倍：超出这个范围的单位要付出代价，
  // 让选音节时优先挑"天然时值就合适"的。
  const preferLo = opts.preferStretchMin ?? 0.8, preferHi = opts.preferStretchMax ?? 1.2;
  const stretchCost = opts.stretchCost ?? 0.8;
  const pool = units.slice();
  const stretchOf = (u, dur) => dur / ((u.endSample - u.startSample) / sampleRateOf(u));
  // 同一个字最多用几次：否则"的""了"这类又短又稳的字会被反复选中，
  // 成品听感上就是同一个音节念几十遍（实测 115 个位置里约 80 个是"的"）。
  const textBudget = opts.textBudget ?? 2;
  const reuseCost = opts.reuseCost ?? 0.5;
  // 多轮规划（单字优先 → 多字兜底 → 放宽移调）必须共用同一张"已用字数"表，
  // 否则每轮各自计数，字数上限就形同虚设（实测复制音节高达 86/107）。
  const used = opts.usedTexts ?? new Map();

  const scoreOf = (u) => u.vr - u.unstable - multiCharCost * Math.max(0, (u.chars ?? 1) - 1);
  const all = targets.map(({ hz, durSec }) => {
    const out = [];
    for (let i = 0; i < pool.length; i += 1) {
      const u = pool[i];
      if (Math.abs(12 * Math.log2(hz / u.f0Median)) > maxShift) continue;
      const st = stretchOf(u, durSec);
      if (!(st >= sMin && st <= sMax)) continue;
      out.push({ i, st });
    }
    return out;
  });
  // 分配顺序：**先满足可行候选最少的位置**（最难的先满足）。
  // 按 target 原顺序贪心会让前面的位置挑走最好的片段，后面的只能反复复用同一段
  // （实测 112 个位置只用到 73 个不同片段；按难度排序后改善明显）。
  const order = all.map((f, i) => ({ i, n: f.length })).sort((a, b) => a.n - b.n);
  const result = new Array(targets.length).fill(null);
  // 已被选作首选的片段：(音源, 起点, 终点)。用集合而不是 pool.splice——
  // splice 会让 all 里缓存的索引失效（实测抛 TypeError）。
  const takenSpans = new Set();
  const spanKey = (u) => `${u.sourceIndex ?? 0}:${u.startSample}-${u.endSample}`;
  // 已用次数：光按"字数预算"约束不够——所有位置的最优解往往落在同一批片段上，
  // 结果就是反复听见同一段音（实测复制率 49%）。直接对"这段源音频已被用几次"加惩罚，
  // 逼系统去挑次优但没被用过的片段。
  const spanUse = new Map();
  const spanPenalty = opts.spanReuseCost ?? 25.0;
  // 音源谱不一致的惩罚系数（每 dB 扣多少分）。默认 8。
  // 这个系数**不是越大越好**：它和"尽量别把人声变速超过 0.8~1.2 倍"互相抢候选——
  // 可选音源被压窄之后只能靠拉伸硬凑时值。实测（第一首，相邻源谱跳变 / 伸缩越界 / 音色）：
  //   系数 0  → 1.69dB / 22% / 0.264
  //   系数 1  → 1.04dB / 67% / 0.278   ← 坏点：惩罚太弱只打乱选材，又不足以压到一致的那一簇
  //   系数 8  → 0.70dB / 33% / 0.266   ← 当前默认，两头都要
  //   系数 15 → 0.34dB / 46% / 0.264
  // 要退回旧行为用 sourceTimbreCost: 0。
  const srcTimbreCost = opts.sourceTimbreCost ?? 8;
  // **原位置匹配**：优先让"源片段在它原本的位置"去填"目标在相同位置"的音。
  // 没有这项时，填充只按音高/时长挑，即使输入就是原唱，也会被拆散重排——
  // 实测原曲输入时"成品 vs 原曲"谱包络距离 0.66、逆序对 1116，原曲测试根本拿不到 0 分。
  const posCost = opts.positionCost ?? 0;
  let srcTotal = 0;
  if (posCost) {
    for (const u of pool) srcTotal = Math.max(srcTotal, u.endSample ?? 0);
    // 用"片段**中点** / 总长"作为位置坐标。
    // 早先用"起点/总长"，和目标那边的"第 k 个音/(n-1)"不是同一把尺子，
    // 结果排序被拽偏（实测把第 3、4 个音对调了）。
    if (srcTotal > 0) {
      for (const u of pool) {
        const mid = ((u.startSample ?? 0) + (u.endSample ?? u.startSample ?? 0)) / 2;
        u.tPos = mid / srcTotal;
      }
    }
  }
  const canRemove = pool.length > targets.length * 2;
  for (const { i } of order) {
    const hz = targets[i].hz, durSec = targets[i].durSec;
    const scored = [];
    for (const { i: ui, st } of all[i]) {
      const u = pool[ui];
      // 不再硬排除已用片段：硬排除会让排在后面的位置一个候选都不剩（进而被迫复用），
      // 改成下面按"已用次数"加罚分，让系统在"换一段"和"音高更准"之间自己权衡。
      // 字数预算按**音源**分别计：不同录音说同一个字，音色完全不同，
      // 混在一起计数会逼着系统复用同一段源音频（实测复制率 54%）。
      const t = u.text ? `${u.sourceIndex ?? 0}:${u.text}` : null;
      const times = t ? (used.get(t) ?? 0) : 0;
      if (t && times >= textBudget) continue;
      const out = st < preferLo || st > preferHi;
      const times2 = spanUse.get(spanKey(u)) ?? 0;
      const penalty = (out ? stretchCost * Math.abs(Math.log2(st)) : 0) + reuseCost * times;
      // 已用过的片段每个加 spanPenalty 分，鼓励换一段
      const spanPen = spanPenalty * times2;
      // 音源一致性：不同录音的整体谱差异会让成品"换人"。
      // `sourceDeviation[si]` 是该音源与其他音源谱距离的中位数（dB），
      // 乘上系数后从分数里扣。默认系数 0（不改现有行为），由调用方显式开启。
      const srcDev = opts.sourceDeviation && u.sourceIndex != null
        ? srcTimbreCost * (opts.sourceDeviation[u.sourceIndex] ?? 0)
        : 0;
      const posPen = posCost && srcTotal > 0 && Number.isFinite(targets[i].t) && Number.isFinite(u.tPos)
        ? posCost * Math.abs(u.tPos - targets[i].t) : 0;
      scored.push({ i: ui, val: scoreOf(u) - shiftCost * Math.abs(12 * Math.log2(hz / u.f0Median)) - penalty - spanPen - srcDev - posPen });
    }
    scored.sort((a, b) => b.val - a.val);
    result[i] = scored.slice(0, keep).map((s) => pool[s.i]);
    if (scored.length) {
      const top = pool[scored[0].i];
      if (top.text) {
        const key = `${top.sourceIndex ?? 0}:${top.text}`;
        used.set(key, (used.get(key) ?? 0) + 1);
      }
      spanUse.set(spanKey(top), (spanUse.get(spanKey(top)) ?? 0) + 1);
      if (canRemove) takenSpans.add(spanKey(top));
    }
  }
  return result.map((r) => r ?? []);
}

function sampleRateOf(u) { return u.sampleRate ?? 22050; }

// ---------------------------------------------------------------- 主流程

/**
 * 保留伴奏、只换人声。
 * @param {object} cfg
 *   accompaniment: Float32Array（单声道，**不会被修改**）
 *   sampleRate
 *   melody: { degrees: [[semi, beats], ...] }
 *   voice: Float32Array 人声源
 *   opts: { durationFill=0.92, vocalTargetDb=-18, engine='vocoder2', ... }
 * @returns {{ok, mix, vocalBus, accompaniment, report}}
 */
export function replaceVocal(cfg) {
  const { accompaniment, sampleRate, melody, voice } = cfg;
  const opts = cfg.opts ?? {};
  const fill = opts.durationFill ?? 0.92;

  // 速度先验：伴奏"演奏一遍旋律"的时长决定真实速度。
  // 没有这个先验时，边界起音强度在半速/倍速之间会摇摆（实测对齐到 60 BPM 而实际 135 BPM）。
  const totalBeats = melody.degrees.reduce((s, d) => s + d[1], 0);
  const pass = opts.tempoPrior === false ? null : estimatePassPeriod(accompaniment, sampleRate, opts);
  const priorBpm = pass && pass.periodSec > 0 && pass.similarity >= (opts.tempoPriorMinSim ?? 0.45)
    ? (totalBeats * 60) / pass.periodSec : null;
  const alignOpts = opts.forceBpm
    ? { ...opts, bpmMin: opts.forceBpm * 0.98, bpmMax: opts.forceBpm * 1.02, bpmStep: 0.1 }
    : priorBpm
      ? { ...opts, bpmMin: priorBpm * (1 - (opts.tempoTolerance ?? 0.15)), bpmMax: priorBpm * (1 + (opts.tempoTolerance ?? 0.15)) }
      : opts;

  const alignment = alignMelody(accompaniment, sampleRate, melody, alignOpts);
  if (!alignment) return { ok: false, code: 'ALIGN_FAILED', message: '找不到可行的速度/相位对齐' };
  const hit = alignmentHitRate(accompaniment, sampleRate, alignment, opts);
  const key = detectKey(accompaniment, sampleRate, opts);
  // 旋律主音放在伴奏的调上（C4=60 基准 + 调性主音音级）
  const tonicMidi = 60 + key.tonicPc + (key.tonicPc > 7 ? -12 : 0);

  // 用实际音符时值收窄候选跨度的时长范围——跨度时长用不上的直接不分析（扫描是最大瓶颈）。
  // 但范围不能退化：短旋律只有两三个音时，min/max 几乎相等甚至相等，
  // 跨度筛选会把候选全部滤掉（实测三音旋律下候选为 0，入口直接 NOT_ENOUGH_UNITS）。
  // 上下沿至少各留 30% 余量，并给一个绝对下限。
  const durList = alignment.timeline.map((t) => t.durSec * fill).filter((v) => v > 0);
  const dMin = durList.length ? Math.min(...durList) : 0.3;
  const dMax = durList.length ? Math.max(...durList) : 1.2;
  const noteDurRange = [
    Math.max(0.12, Math.min(dMin, dMax) * 0.7),
    Math.max(Math.max(dMin, dMax) * 1.3, Math.max(dMin, dMax) + 0.15),
  ];
  const { units, stats } = collectSyllables(voice, sampleRate, {
    ...opts,
    noteDurRange,
  });
  if (units.length < melody.degrees.length) {
    return { ok: false, code: 'NOT_ENOUGH_UNITS', message: `候选音节 ${units.length} 个，少于旋律的 ${melody.degrees.length} 个音` };
  }

  const baseMidi = melody.degrees.map(([semi]) => tonicMidi + semi);
  const oct = opts.vocalOctave !== undefined
    ? { octaveShift: opts.vocalOctave, coverage: baseMidi.length }
    : chooseVocalOctave(baseMidi, units, opts);
  const targets = alignment.timeline.map((t, k) => ({ hz: midiToHz(baseMidi[k] + 12 * oct.octaveShift), durSec: t.durSec * fill }));
  let ranked = planUnits(targets, units, opts);
  let missing = ranked.filter((l) => !l.length).length;
  if (missing > 0) {
    // 候选池太小导致个别音找不到可行音节 → 扩大候选上限重扫一次（只在失败时才付这个代价）
    const wider = collectSyllables(voice, sampleRate, { ...opts, maxCandidates: (opts.maxCandidates ?? 600) * 3, quickScreen: false });
    if (wider.units.length > units.length) {
      const r2 = planUnits(targets, wider.units, opts);
      if (r2.filter((l) => !l.length).length < missing) { ranked = r2; missing = r2.filter((l) => !l.length).length; stats.candidates = wider.units.length; stats.widened = true; }
    }
  }
  if (missing > 0) {
    // 仍然找不到：放宽移调上限。目标频率不变（旋律仍然准），代价只是音色保真度下降。
    const relaxed = opts.maxShiftSemitones ?? 9;
    for (const limit of [relaxed + 3, relaxed + 6]) {
      const r3 = planUnits(targets, units, { ...opts, maxShiftSemitones: limit });
      const m3 = r3.filter((l) => !l.length).length;
      if (m3 < missing) { ranked = r3; missing = m3; stats.relaxedShiftLimit = limit; }
      if (missing === 0) break;
    }
  }
  if (missing) return { ok: false, code: 'NO_FEASIBLE_UNIT', message: `${missing} 个音找不到可行音节（候选 ${stats.candidates} 个）` };

  const vocal = new Float32Array(accompaniment.length);
  const usedSamples = [];
  const rows = [], errs = [];
  let retried = 0;
  const pre = Math.round(0.01 * sampleRate);
  for (let k = 0; k < alignment.timeline.length; k += 1) {
    const t = alignment.timeline[k];
    const { hz, durSec } = targets[k];
    let done = null, tried = 0, lastErr = null;
    for (const unit of ranked[k]) {
      tried += 1;
      const res = renderSyllable(unit, hz, durSec, sampleRate, { engine: opts.engine ?? 'vocoder2' });
      if (res.ok === false) { lastErr = `${res.code} ${res.message}`; continue; }
      done = { unit, res };
      break;
    }
    if (!done) return { ok: false, code: 'RENDER_FAILED', message: `第 ${k} 音：${tried} 个候选全部失败（${lastErr}）` };
    if (tried > 1) retried += 1;
    usedSamples.push(done.unit.samples);
    const at = Math.round(t.startSec * sampleRate) - pre;
    const sig = done.res.signal;
    for (let i = 0; i < sig.length; i += 1) {
      const d2 = at + i;
      if (d2 >= 0 && d2 < vocal.length) vocal[d2] += sig[i];
    }
    const measured = unitFeatures({ samples: done.res.coreSamples }, sampleRate).f0Median || 0;
    const e = measured > 0 ? 1200 * Math.log2(measured / hz) : NaN;
    if (Number.isFinite(e)) errs.push(Math.abs(e));
    rows.push({
      note: k, startSec: +t.startSec.toFixed(3), durSec: +durSec.toFixed(3), target: +hz.toFixed(1),
      srcF0: +done.unit.f0Median.toFixed(1), shift: +(12 * Math.log2(hz / done.unit.f0Median)).toFixed(1),
      srcDurSec: +((done.unit.endSample - done.unit.startSample) / sampleRate).toFixed(3),
      stretch: +(durSec / ((done.unit.endSample - done.unit.startSample) / sampleRate)).toFixed(2),
      errCents: Number.isFinite(e) ? +e.toFixed(1) : null, candidatesTried: tried,
      text: done.unit.text ?? null, chars: done.unit.chars ?? null,
    });
  }

  // 人声后处理只作用于人声总线
  const vRms = Math.sqrt(vocal.reduce((s, v) => s + v * v, 0) / vocal.length) || 1e-9;
  const targetDb = opts.vocalTargetDb ?? -18;
  const vGain = (10 ** (targetDb / 20)) / vRms;
  for (let i = 0; i < vocal.length; i += 1) vocal[i] *= vGain;
  const polished = tuneStem(vocal, sampleRate, { reverb: opts.reverb ?? true });
  const vOut = polished.ok ? polished.signal : vocal;
  const vocalBus = new Float32Array(accompaniment.length);
  for (let i = 0; i < Math.min(vOut.length, accompaniment.length); i += 1) vocalBus[i] = vOut[i];

  // 伴奏逐样本原样保留：只做人声求和，不做任何母带处理
  const mix = new Float32Array(accompaniment.length);
  let over = false;
  for (let i = 0; i < accompaniment.length; i += 1) mix[i] = accompaniment[i] + vocalBus[i];
  const pk0 = mix.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  if (pk0 > 1) {
    // 叠加后过载：只降人声，伴奏仍然不动。
    // 早先用 g = 0.95/pk 整体降人声 —— 但峰值样本常被伴奏主导，
    // 新峰值照样超过 1（0.99 + 0.02×0.94 = 1.009），还是削波。
    // 改成与 fill-notes 同一套逐样本平滑限幅。
    over = true;
    const curve = safeVocalGain(accompaniment, vocalBus, sampleRate, 0.95, 30);
    for (let i = 0; i < vocalBus.length; i += 1) vocalBus[i] *= curve[i];
    for (let i = 0; i < accompaniment.length; i += 1) mix[i] = accompaniment[i] + vocalBus[i];
  }

  // 保真验证：mix − 人声 必须逐样本等于伴奏
  let maxDiff = 0;
  for (let i = 0; i < accompaniment.length; i += 1) maxDiff = Math.max(maxDiff, Math.abs((mix[i] - vocalBus[i]) - accompaniment[i]));

  // 最终混音峰值：必须在这里重新算——限幅之前的值（pk0）不是成品的峰值，
  // 而且早先这里还读了一个已经改名的变量，直接抛 ReferenceError（整个入口不可用）。
  const peak = mix.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

  errs.sort((a, b) => a - b);
  // 变速口径：拉长超过 1.2 倍时走"延音"（头尾自然速度 + 中间稳定段循环），
  // 内容并没有被变速；只有**压缩**到 0.8 倍以下才是真正的超范围变速。
  const sustained = rows.filter((r) => r.stretch > 1.2).length;
  const overCompressed = rows.filter((r) => r.stretch < 0.8).length;
  const inRange = rows.length - sustained - overCompressed;
  const stretchStats = {
    inRange, sustained, overCompressed, total: rows.length,
    min: Math.min(...rows.map((r) => r.stretch)), max: Math.max(...rows.map((r) => r.stretch)),
    note: '拉长超过 1.2 倍的音走延音（头尾自然速度、中间稳定段循环），内容不变速；只有压缩到 0.8 倍以下才是真正的超范围变速',
  };
  // 基线音频：把这些音实际用到的**原始音节**直接拼起来（不做任何合成处理），
  // 供 ASR 复听做对照——用来区分"合成器把字弄糊了"和"ASR 本来就不认唱歌"。
  const gap = Math.round(0.05 * sampleRate);
  const baseLen = usedSamples.reduce((s, x) => s + x.length + gap, 0);
  const baseline = new Float32Array(baseLen);
  let bo = 0;
  for (const x of usedSamples) { baseline.set(x, bo); bo += x.length + gap; }

  return {
    ok: true, mix, vocalBus, accompaniment, baseline,
    report: {
      alignment: { bpm: +alignment.bpm.toFixed(3), phaseSec: +alignment.phaseSec.toFixed(3), beatSec: +alignment.beatSec.toFixed(4), totalBeats: alignment.totalBeats },
      tempoPrior: pass ? { passPeriodSec: +pass.periodSec.toFixed(2), similarity: +pass.similarity.toFixed(3), priorBpm: priorBpm ? +priorBpm.toFixed(1) : null, applied: !!priorBpm } : null,
      alignmentQuality: { hit: hit.hit, total: hit.total, rate: +hit.rate.toFixed(3), boundaryFlux: +hit.boundaryFlux.toFixed(3), trackMeanFlux: +hit.trackMeanFlux.toFixed(3) },
      key: { tonicPc: key.tonicPc, mode: key.mode, score: +key.score.toFixed(4), secondBest: +key.secondBest.toFixed(4), tonicMidi },
      vocalOctave: { shift: oct.octaveShift, coverage: oct.coverage, note: '伴奏不动，人声整体移八度以落在源人声可唱范围内' },
      voice: stats,
      retried,
      stretch: stretchStats,
      accompanimentMaxSampleDiff: maxDiff,
      peak: +peak.toFixed(3), vocalScaledToAvoidClipping: over,
      pitch: errs.length ? { medianCents: +errs[errs.length >> 1].toFixed(2), maxCents: +errs.at(-1).toFixed(2), measured: errs.length } : null,
      rows,
    },
  };
}


