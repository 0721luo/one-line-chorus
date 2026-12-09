// 职责：起音谱形（Y3）、字间能量谷（Y4）、爆破定位（Y6）的专项测试。
// 口径：
//   Y3 以"输出窗 ↔ 该窗实际映射到的源窗"为主（对齐口径），因为固定窗在伸缩比≠1 时比较的是源的不同区域；
//   同时保留 check-articulation.mjs 的固定窗口径（legacy）用于和历史基线对齐。
//   Y4 按 docs/吐字清晰度-方案.md 的"纯人声"口径在只含人声的母线上测，并另报含伴奏的成品干声口径。
//   Y6 的标注点取源单元自身的正向谱通量主峰（10ms 窗 / 2.9ms 步长），经时间映射投到输出。
// 用法：node src/spike/check-onset.mjs [--bands]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, stft } from '../core/voice/dsp.js';
import { segmentTake, unitFeatures } from '../core/analyze.mjs';
import { matchUnits } from '../core/match.mjs';
import { renderSyllable } from '../core/tune.mjs';
import { renderSong } from '../core/render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'output', 'web');
const SR = 22050;
const SPACING = 0.6;          // 旋律 startBeat 0.9 × 60/90
const NOTE_LEN = 0.48;        // 与 check-articulation.mjs 一致的测量窗长
const ONSET_SEC = 0.06, VOWEL_A = 0.12, VOWEL_B = 0.32;
const BANDS = process.argv.includes('--bands');

const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];
const db = (v) => 10 * Math.log10(v + 1e-20);
const pow = (x) => x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length);
const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

/** 2–6kHz 能量 / 0.3–10kHz 能量（dB），与 check-articulation.mjs 同算法。 */
function hfRatio(seg) {
  if (!seg || seg.length < 1024) return NaN;
  const st = stft(seg, { frame: 1024, hop: 512 });
  let hf = 0, all = 0;
  for (const { re, im } of st.frames) {
    for (let k = 1; k < 512; k += 1) {
      const hz = (k * SR) / 1024;
      const p = re[k] * re[k] + im[k] * im[k];
      if (hz >= 300 && hz <= 10000) all += p;
      if (hz >= 2000 && hz <= 6000) hf += p;
    }
  }
  return all > 0 ? 10 * Math.log10(hf / all) : NaN;
}

/**
 * 时间对齐且时长加权的源高频比：取映射到输出窗 [outA,outB) 内的源帧，
 * 按该帧在输出里实际占据的时长（= 时间映射的局部导数 dOut/dSrc）加权。
 * 非均匀时间映射（原样拷贝段 1:1、浊音段伸缩）下，输出窗内各段的时间占比与源窗不同，
 * 不加权就会把"拷贝段占比变大"误记成谱形误差。
 */
function weightedHfRatio(src, timeMap, outA, outB) {
  const st = stft(src, { frame: 1024, hop: 256 });
  let hf = 0, all = 0;
  for (let t = 0; t < st.frames.length; t += 1) {
    const center = t * 256 + 512;
    let seg = null;
    for (const g of timeMap) if (center < g.srcEnd) { seg = g; break; }
    if (!seg) seg = timeMap.at(-1);
    const f = (center - seg.srcStart) / Math.max(1, seg.srcEnd - seg.srcStart);
    const o = seg.outStart + f * (seg.outEnd - seg.outStart);
    if (o < outA || o >= outB) continue;
    const w = (seg.outEnd - seg.outStart) / Math.max(1, seg.srcEnd - seg.srcStart);
    const { re, im } = st.frames[t];
    for (let k = 1; k < 512; k += 1) {
      const hz = (k * SR) / 1024, p = re[k] * re[k] + im[k] * im[k];
      if (hz >= 300 && hz <= 10000) all += w * p;
      if (hz >= 2000 && hz <= 6000) hf += w * p;
    }
  }
  return all > 0 ? 10 * Math.log10(hf / all) : NaN;
}

/** 1/3 倍频程带能量（dB，相对总能量），用于逐带诊断。 */function bandProfile(seg) {
  const centres = [250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000];
  const st = stft(seg, { frame: 1024, hop: 512 });
  const e = new Float64Array(centres.length);
  let all = 0;
  for (const { re, im } of st.frames) {
    for (let k = 1; k < 512; k += 1) {
      const hz = (k * SR) / 1024, p = re[k] * re[k] + im[k] * im[k];
      if (hz >= 200 && hz <= 10000) all += p;
      for (let b = 0; b < centres.length; b += 1) {
        if (hz >= centres[b] / 2 ** (1 / 6) && hz < centres[b] * 2 ** (1 / 6)) e[b] += p;
      }
    }
  }
  return { centres, db: Array.from(e, (v) => 10 * Math.log10(v / (all + 1e-20) + 1e-20)) };
}

/** 正向谱通量序列（10ms 窗、2.9ms 步长），返回 {times, flux}。 */
function positiveFlux(x) {
  const frame = 256, hop = 64;
  const win = Float64Array.from({ length: frame }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (frame - 1)));
  let prev = null;
  const times = [], flux = [];
  for (let off = 0; off + frame <= x.length; off += hop) {
    const re = new Float64Array(frame), im = new Float64Array(frame);
    for (let i = 0; i < frame; i += 1) re[i] = (x[off + i] || 0) * win[i];
    // 直接用 DFT 的前 96 个频点（256 点，奈奎斯特内）——帧很短，用朴素 DFT 足够。
    const mag = new Float64Array(frame / 2 + 1);
    for (let k = 0; k <= frame / 2; k += 1) {
      let a = 0, b = 0;
      for (let i = 0; i < frame; i += 1) {
        const ph = -2 * Math.PI * k * i / frame;
        a += re[i] * Math.cos(ph); b += re[i] * Math.sin(ph);
      }
      mag[k] = Math.hypot(a, b);
    }
    if (prev) {
      let f = 0, tot = 0;
      for (let k = 1; k <= frame / 2; k += 1) { f += Math.max(0, mag[k] - prev[k]); tot += mag[k]; }
      times.push((off + frame / 2) / SR); flux.push(f / (tot + 1e-12));
    }
    prev = mag;
  }
  return { times, flux };
}

/** 主峰：通量最大的位置（秒）。 */
function fluxPeak(x) {
  const { times, flux } = positiveFlux(x);
  let best = -1, at = 0;
  for (let i = 0; i < flux.length; i += 1) if (flux[i] > best) { best = flux[i]; at = times[i]; }
  return { at, value: best, times, flux };
}

/** 在 [t0,t1] 内找通量主峰。 */
function fluxPeakIn(x, t0, t1) {
  const { times, flux } = positiveFlux(x);
  let best = -1, at = NaN;
  for (let i = 0; i < flux.length; i += 1) {
    if (times[i] < t0 || times[i] > t1) continue;
    if (flux[i] > best) { best = flux[i]; at = times[i]; }
  }
  return { at, value: best };
}

/** 输出样本 → 源样本（按 timeMap 分段线性；缺省按整段均匀伸缩）。 */
function makeMapper(timeMap, outLen, srcLen) {
  if (!Array.isArray(timeMap) || !timeMap.length) {
    return (n) => Math.max(0, Math.min(srcLen - 1, (n * srcLen) / outLen));
  }
  return (n) => {
    for (const s of timeMap) {
      if (n < s.outEnd) {
        const f = (n - s.outStart) / Math.max(1, s.outEnd - s.outStart);
        return Math.max(0, Math.min(srcLen - 1, s.srcStart + f * (s.srcEnd - s.srcStart)));
      }
    }
    const last = timeMap.at(-1);
    return last.srcEnd;
  };
}

/** 源样本 → 输出样本（timeMap 的逆映射），用于把源上的标注点投到输出时间轴。 */
function makeInverseMapper(timeMap, outLen, srcLen) {
  if (!Array.isArray(timeMap) || !timeMap.length) {
    return (s) => Math.max(0, Math.min(outLen - 1, (s * outLen) / srcLen));
  }
  return (s) => {
    const c = Math.max(0, Math.min(srcLen - 1, s));
    for (const g of timeMap) {
      if (c < g.srcEnd) {
        const f = (c - g.srcStart) / Math.max(1, g.srcEnd - g.srcStart);
        return Math.max(0, Math.min(outLen - 1, g.outStart + f * (g.outEnd - g.outStart)));
      }
    }
    return timeMap.at(-1).outEnd;
  };
}

// ---------------- 重建真实人声管线（与 run-web.mjs 同一路径） ----------------
const BOUNDARIES = [0.35, 1.20, 1.63, 2.22, 2.95, 3.58, 4.45, 5.13, 5.60];
const PENTA = [64, 67, 69, 72, 74];
const src = load(path.join(ROOT, 'samples', 'web', 'seg-48-54.wav'));
const seg = segmentTake(src, SR, { takeId: 'web1', expectedCount: 8, boundaries: BOUNDARIES });
if (seg.ok === false) { console.error('切分失败：', seg.code, seg.message); process.exit(1); }
const units = seg.units;
for (const u of units) {
  const med = u.f0Median;
  if (!(med > 0)) continue;
  for (let t = 0; t < u.f0Frames.length; t += 1) {
    if (u.voicedMask[t] !== 1) continue;
    const f = u.f0Frames[t];
    if (f > med * 1.5 || f < med / 1.5) { u.f0Frames[t] = 0; u.voicedMask[t] = 0; }
  }
}
{
  const good = (u) => u.f0Median > 0 && u.voicedMask.reduce((a, b) => a + b, 0) / u.voicedMask.length >= 0.4;
  const ok = units.map((u) => good(u));
  for (let i = 0; i < units.length; i += 1) {
    if (ok[i]) continue;
    let s = -1;
    for (let d = 1; d < units.length; d += 1) {
      if (i - d >= 0 && ok[i - d]) { s = i - d; break; }
      if (i + d < units.length && ok[i + d]) { s = i + d; break; }
    }
    if (s < 0) continue;
    units[i] = { ...units[s], index: i, samples: units[s].samples };
    ok[i] = true;
  }
}
const notes = units.map((u) => {
  let best = PENTA[0], bestD = Infinity;
  for (const m of PENTA) {
    const d = Math.abs(1200 * Math.log2(u.f0Median / midiToHz(m)));
    if (d < bestD) { bestD = d; best = m; }
  }
  return { midi: best };
});
const beatSec = 60 / 90;
const song = { bpm: 90, totalBeats: 8 * 0.9, notes: notes.map((n, k) => ({ midi: n.midi, startBeat: k * 0.9, durBeat: 0.66 })), sampleRate: SR };
const melody = { contractVersion: 'v2', bpm: 90, notes: song.notes };
const matched = matchUnits({ web1: units }, melody, { bpm: 90, maxShiftSemitones: 9 });
if (matched.ok === false) { console.error('匹配失败：', matched.code, matched.message); process.exit(1); }

const stems = [], renders = [];
// 试验开关：ONSET_OPTS='{"cepOrder":40}' 之类的 JSON 会并入 renderSyllable 的 opts，便于扫参数。
const EXTRA_OPTS = process.env.ONSET_OPTS ? JSON.parse(process.env.ONSET_OPTS) : {};
for (const a of matched.assignments) {
  const note = melody.notes[a.noteIndex];
  const unit = units[a.unitIndex];
  const res = renderSyllable(unit, midiToHz(note.midi), note.durBeat * beatSec, SR, { engine: 'vocoder2', ...EXTRA_OPTS });
  if (res.ok === false) { console.error(`第 ${a.noteIndex} 音失败：`, res.code, res.message); process.exit(1); }
  stems.push({ noteIndex: a.noteIndex, samples: res.signal });
  renders.push({ ...res, unit, unitIndex: a.unitIndex, noteIndex: a.noteIndex });
}

// 纯人声母线：复刻 render.mjs addVoices 的余量与交叉淡化规则，不加铺底与节拍脉冲。
function voiceOnlyBus(stemsIn, songIn) {
  const length = Math.round(songIn.totalBeats * 60 / songIn.bpm * SR);
  const bus = new Float32Array(length);
  const fadeIn = Math.round(0.005 * SR), fadeOut = Math.round(0.015 * SR);
  const inGain = (j) => Math.min(1, j / fadeIn);
  const outGain = (j, post) => Math.min(1, (post - 1 - j) / fadeOut);
  const rows = songIn.notes.map((n, i) => {
    const coreStart = Math.round(n.startBeat * beatSec * SR), coreLength = Math.round(n.durBeat * beatSec * SR);
    const full = stemsIn[i].samples, pre = Math.round(0.01 * SR), post = Math.round(0.02 * SR);
    return { full, pre, post, coreStart, coreEnd: coreStart + coreLength, fullStart: coreStart - pre, fullEnd: coreStart + coreLength + post, coreLength };
  });
  for (const r of rows) {
    for (let j = 0; j < r.coreLength; j += 1) bus[r.coreStart + j] += r.full[r.pre + j];
    for (let at = Math.max(0, r.fullStart); at < r.coreStart; at += 1) { const j = at - r.fullStart; bus[at] += r.full[j] * inGain(j); }
    for (let at = r.coreEnd; at < Math.min(bus.length, r.fullEnd); at += 1) { const j = at - r.coreEnd; bus[at] += r.full[r.pre + r.coreLength + j] * outGain(j, r.post); }
  }
  for (let i = 1; i < rows.length; i += 1) {
    const left = rows[i - 1], right = rows[i];
    const from = Math.max(0, left.coreEnd, right.fullStart), to = Math.min(bus.length, right.coreStart, left.fullEnd);
    for (let j = 0; j < to - from; j += 1) {
      const at = from + j, t = (j + 1) / (to - from + 1);
      const lj = at - left.coreEnd, rj = at - right.fullStart;
      bus[at] = left.full[left.pre + left.coreLength + lj] * outGain(lj, left.post) * (1 - t) + right.full[rj] * inGain(rj) * t;
    }
  }
  return bus;
}
const voiceBus = voiceOnlyBus(stems, song);
const rendered = renderSong(matched.assignments, stems, song, { sampleRate: SR, droneGain: 0, voiceGain: 0.8 });

const metrics = { generatedAt: new Date().toISOString(), onset: [], valley: [], burst: [] };
const failures = [];

// ---------------- Y3：起音高频比 ----------------
console.log('=== Y3 起音高频比（2–6kHz / 0.3–10kHz） ===');
console.log('  [对齐口径] 输出窗 ↔ 该窗实际映射到的源窗；[固定窗] check-articulation.mjs 口径');
const alignedDiffs = [], legacyDiffs = [];
for (const r of renders) {
  const y = r.coreSamples, u = r.unit.samples;
  const mapper = makeMapper(r.timeMap, y.length, u.length);
  const on = (buf, a, b) => buf.subarray(Math.round(a * SR), Math.max(Math.round(a * SR) + 1, Math.round(b * SR)));
  const yOn = on(y, 0, ONSET_SEC), yVo = on(y, VOWEL_A, Math.min(VOWEL_B, y.length / SR));
  const hasMap = Array.isArray(r.timeMap) && r.timeMap.length > 0;
  const sOn = u.subarray(Math.round(mapper(0)), Math.round(mapper(ONSET_SEC * SR)));
  const sVo = u.subarray(Math.round(mapper(VOWEL_A * SR)), Math.round(mapper(Math.min(VOWEL_B * SR, y.length))));
  const srcOnAligned = hasMap ? weightedHfRatio(u, r.timeMap, 0, ONSET_SEC * SR) : hfRatio(sOn);
  const srcVoAligned = hasMap ? weightedHfRatio(u, r.timeMap, VOWEL_A * SR, Math.min(VOWEL_B * SR, y.length)) : hfRatio(sVo);
  const outAligned = hfRatio(yOn) - hfRatio(yVo), srcAligned = srcOnAligned - srcVoAligned;
  // 固定窗口径：源用 unit 起点起的固定窗
  const sOnF = on(u, 0, ONSET_SEC), sVoF = on(u, VOWEL_A, Math.min(VOWEL_B, u.length / SR));
  const outLegacy = hfRatio(yOn) - hfRatio(yVo), srcLegacy = hfRatio(sOnF) - hfRatio(sVoF);
  // 固定窗口径的"地板"：同一源、只是把窗换成映射窗，误差与合成质量无关。
  const floor = Math.abs(srcAligned - srcLegacy);
  const dA = outAligned - srcAligned, dL = outLegacy - srcLegacy;
  alignedDiffs.push(Math.abs(dA)); legacyDiffs.push(Math.abs(dL));
  metrics.onset.push({ note: r.noteIndex, aligned: +dA.toFixed(2), legacy: +dL.toFixed(2), legacyFloor: +floor.toFixed(2) });
  console.log(`  第 ${r.noteIndex} 字：对齐 Δ ${dA.toFixed(2)}dB（起音 ${hfRatio(yOn).toFixed(2)} / 源 ${srcOnAligned.toFixed(2)}，元音 ${hfRatio(yVo).toFixed(2)} / 源 ${srcVoAligned.toFixed(2)}）；固定窗 Δ ${dL.toFixed(2)}dB（其中区域错位地板 ${floor.toFixed(2)}dB）`);
  if (BANDS) {
    const a = bandProfile(yOn), b = bandProfile(sOn);
    const diffs = a.db.map((v, i) => v - b.db[i]);
    const worst = diffs.map((v, i) => [a.centres[i], v]).sort((p, q) => Math.abs(q[1]) - Math.abs(p[1])).slice(0, 4);
    console.log(`     起音逐带最差：${worst.map(([f, v]) => `${f}Hz ${v >= 0 ? '+' : ''}${v.toFixed(1)}dB`).join('，')}`);
    const c = bandProfile(yVo), d = bandProfile(sVo);
    const dv = c.db.map((v, i) => v - d.db[i]);
    const worstV = dv.map((v, i) => [c.centres[i], v]).sort((p, q) => Math.abs(q[1]) - Math.abs(p[1])).slice(0, 5);
    console.log(`     元音逐带最差：${worstV.map(([f, v]) => `${f}Hz ${v >= 0 ? '+' : ''}${v.toFixed(1)}dB`).join('，')}`);
  }
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
const maxOf = (a) => Math.max(...a);
console.log(`  对齐口径：中位 ${median(alignedDiffs).toFixed(2)}dB（要求 ≤3），最大 ${maxOf(alignedDiffs).toFixed(2)}dB（要求 ≤6）`);
console.log(`  固定窗口径：中位 ${median(legacyDiffs).toFixed(2)}dB，最大 ${maxOf(legacyDiffs).toFixed(2)}dB；区域错位地板 中位 ${median(metrics.onset.map(o => o.legacyFloor)).toFixed(2)}dB`);
metrics.onsetMedian = +median(alignedDiffs).toFixed(2); metrics.onsetMax = +maxOf(alignedDiffs).toFixed(2);
metrics.onsetLegacyMedian = +median(legacyDiffs).toFixed(2); metrics.onsetLegacyMax = +maxOf(legacyDiffs).toFixed(2);
if (!(median(alignedDiffs) <= 3)) failures.push(`Y3 对齐中位 ${metrics.onsetMedian}dB > 3`);
if (!(maxOf(alignedDiffs) <= 6)) failures.push(`Y3 对齐单字最大 ${metrics.onsetMax}dB > 6`);

// ---------------- Y4：字间能量谷 ----------------
console.log('\n=== Y4 字间能量谷（5ms RMS，弱侧 100ms 窗） ===');
const rmsWin = (buf, t0, len) => Math.sqrt(pow(buf.subarray(Math.max(0, Math.round(t0 * SR)), Math.min(buf.length, Math.round((t0 + len) * SR)))));
for (const [label, buf] of [['纯人声', voiceBus], ['成品干声(含伴奏)', rendered.mix]]) {
  let worst = Infinity, worstDur = Infinity, worstAt = -1;
  const depths = [];
  for (let k = 0; k < 7; k += 1) {
    const gapStart = k * SPACING + NOTE_LEN, gapMid = (gapStart + (k + 1) * SPACING) / 2;
    const v = rmsWin(buf, gapMid - 0.01, 0.02);
    const left = rmsWin(buf, k * SPACING + NOTE_LEN - 0.1, 0.1), right = rmsWin(buf, (k + 1) * SPACING, 0.1);
    const ref = Math.min(left, right);
    const depth = ref > 1e-9 ? -20 * Math.log10(Math.max(v, 1e-12) / ref) : Infinity;
    // 持续时间：从谷中点向两侧扩展，只要 5ms RMS 仍比弱侧低 15dB 就继续。
    let a = gapMid, b = gapMid;
    const ok = (t) => { const r = rmsWin(buf, t - 0.0025, 0.005); return ref > 1e-9 ? -20 * Math.log10(Math.max(r, 1e-12) / ref) >= 15 : true; };
    while (a - 0.005 >= k * SPACING + NOTE_LEN - 0.02 && ok(a - 0.005)) a -= 0.005;
    while (b + 0.005 <= (k + 1) * SPACING + 0.02 && ok(b + 0.005)) b += 0.005;
    const durMs = (b - a) * 1000;
    depths.push(depth);
    if (depth < worst) { worst = depth; worstAt = k; }
    if (durMs < worstDur) worstDur = durMs;
    metrics.valley.push({ bus: label, k, depthDb: Number.isFinite(depth) ? +depth.toFixed(1) : 'inf', durMs: +durMs.toFixed(0) });
    console.log(`  [${label}] ${k}→${k + 1}：比弱侧低 ${Number.isFinite(depth) ? depth.toFixed(1) : '∞'}dB，持续 ${durMs.toFixed(0)}ms`);
  }
  console.log(`  [${label}] 最浅 ${Number.isFinite(worst) ? worst.toFixed(1) : '∞'}dB（第 ${worstAt} 界），最短持续 ${worstDur.toFixed(0)}ms`);
  if (label === '纯人声') {
    metrics.valleyWorstDb = Number.isFinite(worst) ? +worst.toFixed(1) : 'inf';
    metrics.valleyWorstDurMs = +worstDur.toFixed(0);
    if (!(worst >= 15)) failures.push(`Y4 纯人声最浅谷 ${metrics.valleyWorstDb}dB < 15`);
    if (!(worstDur >= 20)) failures.push(`Y4 纯人声谷持续 ${metrics.valleyWorstDurMs}ms < 20ms`);
  } else metrics.valleyMixWorstDb = Number.isFinite(worst) ? +worst.toFixed(1) : 'inf';
}

// ---------------- Y6：爆破定位 ----------------
console.log('\n=== Y6 爆破定位（正向谱通量主峰，10ms 窗 / 2.9ms 步长） ===');
let worstBurst = 0;
for (const r of renders) {
  const y = r.coreSamples, u = r.unit.samples;
  const inverse = makeInverseMapper(r.timeMap, y.length, u.length);
  const peakSrc = fluxPeak(u);
  const mark = inverse(peakSrc.at * SR) / SR;
  const lo = Math.max(0, mark - 0.06), hi = Math.min(y.length / SR, mark + 0.06);
  const peakOut = fluxPeakIn(y, lo, hi);
  const errMs = Math.abs(peakOut.at - mark) * 1000;
  worstBurst = Math.max(worstBurst, errMs);
  metrics.burst.push({ note: r.noteIndex, markSec: +mark.toFixed(4), outSec: +peakOut.at.toFixed(4), errMs: +errMs.toFixed(1), srcFlux: +peakSrc.value.toFixed(3), outFlux: +peakOut.value.toFixed(3) });
  console.log(`  第 ${r.noteIndex} 字：标注 ${mark.toFixed(3)}s，输出主峰 ${peakOut.at.toFixed(3)}s，误差 ${errMs.toFixed(1)}ms（通量 源 ${peakSrc.value.toFixed(3)} / 出 ${peakOut.value.toFixed(3)}）`);
}
metrics.burstWorstMs = +worstBurst.toFixed(1);
console.log(`  最大误差 ${worstBurst.toFixed(1)}ms（要求 ≤10ms）`);
if (!(worstBurst <= 10)) failures.push(`Y6 爆破定位最大误差 ${metrics.burstWorstMs}ms > 10ms`);

// ---------------- 附：真实素材音高 ----------------
console.log('\n=== 附：真实素材音高（Y1 口径，YIN） ===');
const pitchErrs = [];
for (const r of renders) {
  const f = unitFeatures({ samples: r.coreSamples }, SR).f0Median || 0;
  const err = f > 0 ? 1200 * Math.log2(f / r.targetHz) : NaN;
  pitchErrs.push(Math.abs(err));
  console.log(`  第 ${r.noteIndex} 字：目标 ${r.targetHz.toFixed(1)}Hz，实测 ${f.toFixed(1)}Hz（${err.toFixed(1)} 音分），校正 ${r.corrections} 次`);
}
metrics.pitchMaxCents = +Math.max(...pitchErrs).toFixed(1);
console.log(`  最大 ${metrics.pitchMaxCents} 音分（要求 ≤10）`);
if (!(metrics.pitchMaxCents <= 10)) failures.push(`Y1 真实素材最大音高误差 ${metrics.pitchMaxCents} 音分 > 10`);

metrics.failures = failures; metrics.pass = failures.length === 0;
fs.writeFileSync(path.join(OUT, 'onset-metrics.json'), JSON.stringify(metrics, null, 2), 'utf8');
console.log('\n=== 结论 ===');
if (failures.length) { failures.forEach((f) => console.log(`  [FAIL] ${f}`)); process.exitCode = 1; }
else console.log('  全部通过');
console.log('  报告：output/web/onset-metrics.json');
