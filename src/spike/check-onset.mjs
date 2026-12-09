// 职责：起音谱形（Y3）、字间能量谷（Y4）、爆破定位（Y6）的专项测试，另附音高/谐噪比的分段统计。
// 口径（2026-12-09 按 GPT 独立审查修正）：
//   Y3 把"辅音释放段"与"稳定元音段"分开对齐、各自与源比较，并单独报"辅音相对元音电平"；
//      源侧按该帧在输出中实际占据的时长加权（非均匀时间映射下占比不同，不加权会把拷贝段占比算成谱形误差）。
//      窗长 <30ms 或能量低于该字峰值 −45dB 的段判为"不可测"，不进入统计但逐条列出。
//   Y4 在纯人声母线上、按谱面实际的 coreEnd/coreStart 测连续 5ms RMS；连唱/短间隔/正常间隔/句尾分开判。
//   Y6 只统计确有爆破的字：标注点取源单元的释放点（通量峰 + 前有闭塞），映射到输出后分别统计
//      漏检、误检、定位偏差。本素材没有人工标注，标注点由源自身导出，属于"源自证"，只能证明重合成没有移动或抹掉爆破。
// 用法：node src/spike/check-onset.mjs [--bands]；ONSET_OPTS='{"cepOrder":34}' 可并入 renderSyllable 的 opts。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, stft } from '../core/voice/dsp.js';
import { segmentTake, unitFeatures } from '../core/analyze.mjs';
import { matchUnits } from '../core/match.mjs';
import { renderSyllable } from '../core/tune.mjs';
import { renderSong } from '../core/render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'output', 'web');
const SR = 22050;
const MIN_SEG_SEC = 0.03;      // 短于 30ms 的段不可测
const MIN_SEG_DB = -45;        // 能量低于该字峰值 −45dB 的段不可测
const BANDS = process.argv.includes('--bands');

const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];
const pow = (x) => x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length);
const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };

/** 2–6kHz 能量 / 0.3–10kHz 能量（dB），与 check-articulation.mjs 同算法。 */
function hfRatio(seg) {
  if (!seg || seg.length < 1024) return NaN;
  const st = stft(seg, { frame: 1024, hop: 512 });
  let hf = 0, all = 0;
  for (const { re, im } of st.frames) {
    for (let k = 1; k < 512; k += 1) {
      const hz = (k * SR) / 1024, p = re[k] * re[k] + im[k] * im[k];
      if (hz >= 300 && hz <= 10000) all += p;
      if (hz >= 2000 && hz <= 6000) hf += p;
    }
  }
  return all > 0 ? 10 * Math.log10(hf / all) : NaN;
}

/**
 * 与 weightedHfRatio 同一帧网格的高频比：只取帧中心落在 [a,b) 内的帧（1024 点窗、256 步长）。
 * 输出侧必须用它——用 stft(seg) 会漏掉段尾约 23ms（帧覆盖不到），而源侧是按帧中心选的，两边口径不一致。
 */
function hfRatioCentered(buf, a, b) {
  const st = stft(buf, { frame: 1024, hop: 256 });
  let hf = 0, all = 0, n = 0;
  for (let t = 0; t < st.frames.length; t += 1) {
    const center = t * 256 + 512;
    if (center < a || center >= b) continue;
    n += 1;
    const { re, im } = st.frames[t];
    for (let k = 1; k < 512; k += 1) {
      const hz = (k * SR) / 1024, p = re[k] * re[k] + im[k] * im[k];
      if (hz >= 300 && hz <= 10000) all += p;
      if (hz >= 2000 && hz <= 6000) hf += p;
    }
  }
  return n > 0 && all > 0 ? 10 * Math.log10(hf / all) : NaN;
}

/** 时间对齐且时长加权的源高频比：映射到输出窗内的源帧，按局部 dOut/dSrc 加权。 */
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

/** 同样口径的时长加权 RMS（线性），用于"辅音相对元音电平"。 */
function weightedRms(src, timeMap, outA, outB) {
  const st = stft(src, { frame: 1024, hop: 256 });
  let e = 0, w = 0;
  for (let t = 0; t < st.frames.length; t += 1) {
    const center = t * 256 + 512;
    let seg = null;
    for (const g of timeMap) if (center < g.srcEnd) { seg = g; break; }
    if (!seg) seg = timeMap.at(-1);
    const f = (center - seg.srcStart) / Math.max(1, seg.srcEnd - seg.srcStart);
    const o = seg.outStart + f * (seg.outEnd - seg.outStart);
    if (o < outA || o >= outB) continue;
    const wt = (seg.outEnd - seg.outStart) / Math.max(1, seg.srcEnd - seg.srcStart);
    const { re, im } = st.frames[t];
    let p = 0;
    for (let k = 1; k < 512; k += 1) p += re[k] * re[k] + im[k] * im[k];
    e += wt * p; w += wt;
  }
  return w > 0 ? Math.sqrt(e / w) : 0;
}

/** 1/3 倍频程带能量（dB，相对总能量），用于逐带诊断。 */
function bandProfile(seg) {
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

/** 正向谱通量序列（10ms 窗、2.9ms 步长）。 */
function positiveFlux(x) {
  const frame = 256, hop = 64;
  const win = Float64Array.from({ length: frame }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (frame - 1)));
  let prev = null;
  const times = [], flux = [];
  for (let off = 0; off + frame <= x.length; off += hop) {
    const re = new Float64Array(frame);
    for (let i = 0; i < frame; i += 1) re[i] = (x[off + i] || 0) * win[i];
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

/** 源单元上的通量峰列表（含时间与强度）。 */
function fluxPeaks(x) {
  const { times, flux } = positiveFlux(x);
  const peaks = [];
  for (let i = 1; i + 1 < flux.length; i += 1) {
    if (flux[i] >= flux[i - 1] && flux[i] > flux[i + 1]) peaks.push({ at: times[i], value: flux[i] });
  }
  return peaks;
}

/** 10ms 窗 RMS（dBFS）。 */
function rmsWinDb(buf, t0, len) {
  const a = Math.max(0, Math.round(t0 * SR)), b = Math.min(buf.length, Math.round((t0 + len) * SR));
  if (b <= a) return -Infinity;
  return 10 * Math.log10(pow(buf.subarray(a, b)) + 1e-20);
}

/** 爆破释放点：通量峰 ≥ 峰值一半，且峰前 15ms 的能量比峰后 15ms 低 10dB 以上（前有闭塞）。 */
function burstRelease(x) {
  const peaks = fluxPeaks(x);
  if (!peaks.length) return null;
  const max = Math.max(...peaks.map((p) => p.value));
  for (const p of peaks) {
    if (p.value < 0.5 * max) continue;
    const before = rmsWinDb(x, p.at - 0.03, 0.015), after = rmsWinDb(x, p.at, 0.015);
    if (after - before >= 10) return { at: p.at, value: p.value, max };
  }
  return null;
}

/** 源样本 → 输出样本（timeMap 的逆映射）。 */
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

/** 归一化自相关峰的中位 HNR（dB），与 spectral-check.mjs 同算法。 */
function hnrDb(x) {
  const frame = 1024, hop = 512, minLag = Math.round(SR / 1200), maxLag = Math.round(SR / 70);
  if (x.length < frame * 2) return NaN;
  const energies = [];
  for (let off = 0; off + frame <= x.length; off += hop) { let e = 0; for (let i = 0; i < frame; i += 1) e += x[off + i] ** 2; energies.push(e / frame); }
  const sorted = [...energies].sort((a, b) => a - b), med = sorted[sorted.length >> 1] || 0;
  const vals = [];
  for (let off = 0, idx = 0; off + frame <= x.length; off += hop, idx += 1) {
    if (energies[idx] < 0.5 * med) continue;
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let num = 0, ea = 0, eb = 0;
      for (let i = 0; i + lag < frame; i += 1) { const a = x[off + i], b = x[off + i + lag]; num += a * b; ea += a * a; eb += b * b; }
      const r = num / Math.sqrt(ea * eb + 1e-30);
      if (r > best) best = r;
    }
    vals.push(best);
  }
  if (!vals.length) return NaN;
  vals.sort((a, b) => a - b);
  const r = Math.min(0.9999, Math.max(1e-4, vals[vals.length >> 1]));
  return 10 * Math.log10(r / (1 - r));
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
const coreBounds = song.notes.map((n) => ({
  start: Math.round(n.startBeat * beatSec * SR), end: Math.round((n.startBeat + n.durBeat) * beatSec * SR),
}));
function voiceOnlyBus() {
  const length = Math.round(song.totalBeats * 60 / song.bpm * SR);
  const bus = new Float32Array(length);
  const fadeIn = Math.round(0.005 * SR), fadeOut = Math.round(0.015 * SR);
  const inGain = (j) => Math.min(1, j / fadeIn);
  const outGain = (j, post) => Math.min(1, (post - 1 - j) / fadeOut);
  const pre = Math.round(0.01 * SR), post = Math.round(0.02 * SR);
  const rows = stems.map((s, i) => ({
    full: s.samples, pre, post, coreStart: coreBounds[i].start, coreEnd: coreBounds[i].end,
    coreLength: coreBounds[i].end - coreBounds[i].start, fullStart: coreBounds[i].start - pre, fullEnd: coreBounds[i].end + post,
  }));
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
const voiceBus = voiceOnlyBus();
const rendered = renderSong(matched.assignments, stems, song, { sampleRate: SR, droneGain: 0, voiceGain: 0.8 });

const metrics = { generatedAt: new Date().toISOString(), onset: [], valley: [], burst: [], pitch: [] };
const failures = [];

/**
 * 源侧的辅音释放段终点（样本）。**只由源决定**，与渲染器无关——
 * 早先用渲染器的 `copied` 标志决定分母，漏拷的辅音会直接退出统计（分母被污染）。
 * 判据：单元开头的连续清音帧，且能量高于该字峰值 −45dB、长度 ≥30ms。
 */
function sourceConsonantEnd(unit) {
  const x = unit.samples;
  const u = unitFeatures({ samples: x }, SR);
  if (u.ok === false) return 0;
  const hop = u.hopSize ?? 256;
  let peak = 0;
  for (let off = 0; off + 220 <= x.length; off += 110) peak = Math.max(peak, pow(x.subarray(off, off + 220)));
  const peakDb = 10 * Math.log10(peak + 1e-20);
  let end = 0;
  for (let t = 0; t < u.voicedMask.length; t += 1) {
    if (u.voicedMask[t] === 1) break;
    const a = t * hop, b = Math.min(x.length, a + hop);
    if (b <= a) break;
    if (10 * Math.log10(pow(x.subarray(a, b)) + 1e-20) < peakDb + MIN_SEG_DB) break;
    end = b;
  }
  return end / SR >= MIN_SEG_SEC ? end : 0;
}

// ---------------- Y3：辅音释放段 / 稳定元音段分开对齐 ----------------
console.log('=== Y3 起音高频比（2–6kHz / 0.3–10kHz）：辅音释放段与稳定元音段分开对齐 ===');
const dC = [], dV = [], dL = [];
let shouldCopy = 0, didCopy = 0;
const missedCopies = [];
for (const r of renders) {
  const y = r.coreSamples, u = r.unit.samples, L = y.length;
  const tm = r.timeMap;
  // 分母由**源**决定（冻结口径）；渲染器的 copied 标志只用来统计"该拷的有没有拷"。
  const srcCEnd = sourceConsonantEnd(r.unit);
  let cEnd = 0;
  if (tm && tm.length && tm[0].copied) cEnd = tm[0].outEnd;
  if (srcCEnd > 0) {
    shouldCopy += 1;
    if (cEnd > 0) didCopy += 1;
    else missedCopies.push(r.noteIndex);
  }
  let vEnd = L;
  if (tm && tm.length && tm[tm.length - 1].copied) vEnd = tm[tm.length - 1].outStart;
  const peakDb = 10 * Math.log10(Math.max(...Array.from({ length: Math.floor(L / 110) }, (_, i) => pow(y.subarray(i * 110, i * 110 + 220)))) + 1e-20);
  const segDb = (a, b) => (b - a >= 1024 ? 10 * Math.log10(pow(y.subarray(a, b)) + 1e-20) : NaN);
  const measurable = (a, b) => (b - a) / SR >= MIN_SEG_SEC && segDb(a, b) >= peakDb + MIN_SEG_DB;
  const row = { note: r.noteIndex, cEndMs: +(cEnd / SR * 1000).toFixed(0), vEndMs: +(vEnd / SR * 1000).toFixed(0), srcHasConsonant: srcCEnd > 0, copied: cEnd > 0 };
  if (measurable(0, cEnd)) {
    const o = hfRatioCentered(y, 0, cEnd), s = weightedHfRatio(u, tm, 0, cEnd);
    row.cDelta = +(o - s).toFixed(2); row.cOut = +o.toFixed(2); row.cSrc = +s.toFixed(2);
    dC.push(Math.abs(o - s));
  } else row.cDelta = srcCEnd > 0 && cEnd === 0 ? '源有辅音但未拷贝' : cEnd === 0 ? '无清音起音' : '不可测';
  if (measurable(cEnd, vEnd)) {
    const o = hfRatioCentered(y, cEnd, vEnd), s = weightedHfRatio(u, tm, cEnd, vEnd);
    row.vDelta = +(o - s).toFixed(2); row.vOut = +o.toFixed(2); row.vSrc = +s.toFixed(2);
    dV.push(Math.abs(o - s));
  } else row.vDelta = '不可测';
  if (measurable(0, cEnd) && measurable(cEnd, vEnd)) {
    const outL = 20 * Math.log10(Math.sqrt(pow(y.subarray(0, cEnd))) / Math.sqrt(pow(y.subarray(cEnd, vEnd))));
    const srcL = 20 * Math.log10(weightedRms(u, tm, 0, cEnd) / weightedRms(u, tm, cEnd, vEnd));
    row.levelDelta = +(outL - srcL).toFixed(2); row.levelOut = +outL.toFixed(2); row.levelSrc = +srcL.toFixed(2);
    dL.push(Math.abs(outL - srcL));
  } else row.levelDelta = '不可测';
  metrics.onset.push(row);
  console.log(`  第 ${row.note} 字：辅音段 0~${row.cEndMs}ms Δ ${row.cDelta}；元音段 ${row.cEndMs}~${row.vEndMs}ms Δ ${row.vDelta}；辅音相对元音电平 Δ ${row.levelDelta}dB`);
  if (BANDS && measurable(0, cEnd)) {
    const a = bandProfile(y.subarray(0, cEnd)), b = bandProfile(u.subarray(0, Math.round(u.length * cEnd / L)));
    const worst = a.db.map((v, i) => [a.centres[i], v - b.db[i]]).sort((p, q) => Math.abs(q[1]) - Math.abs(p[1])).slice(0, 4);
    console.log(`     辅音段逐带最差：${worst.map(([f, v]) => `${f}Hz ${v >= 0 ? '+' : ''}${v.toFixed(1)}dB`).join('，')}`);
  }
}
const maxOf = (a) => (a.length ? Math.max(...a) : NaN);
metrics.onsetConsonant = { n: dC.length, median: +median(dC).toFixed(2), max: +maxOf(dC).toFixed(2) };
metrics.onsetVowel = { n: dV.length, median: +median(dV).toFixed(2), max: +maxOf(dV).toFixed(2) };
metrics.consonantLevel = { n: dL.length, median: +median(dL).toFixed(2), max: +maxOf(dL).toFixed(2) };
console.log(`  辅音释放段（n=${dC.length}）：中位 ${metrics.onsetConsonant.median}dB，最大 ${metrics.onsetConsonant.max}dB`);
console.log(`  稳定元音段（n=${dV.length}）：中位 ${metrics.onsetVowel.median}dB，最大 ${metrics.onsetVowel.max}dB`);
console.log(`  辅音相对元音电平（n=${dL.length}）：中位 ${metrics.consonantLevel.median}dB，最大 ${metrics.consonantLevel.max}dB`);
// 辅音拷贝覆盖率：分母由**源**决定（冻结口径），渲染器漏拷的字在这里被计数而不是悄悄退出分母。
metrics.copyCoverage = { shouldCopy, didCopy, missed: missedCopies };
console.log(`  辅音拷贝覆盖率：${didCopy}/${shouldCopy}${missedCopies.length ? `（漏拷：第 ${missedCopies.join('、')} 字）` : ''}`);
if (missedCopies.length) failures.push(`Y3 源有辅音但未拷贝：第 ${missedCopies.join('、')} 字`);
if (!(median(dC) <= 3)) failures.push(`Y3 辅音段中位 ${metrics.onsetConsonant.median}dB > 3`);
if (!(maxOf(dC) <= 6)) failures.push(`Y3 辅音段单字最大 ${metrics.onsetConsonant.max}dB > 6`);
if (!(median(dV) <= 3)) failures.push(`Y3 元音段中位 ${metrics.onsetVowel.median}dB > 3`);
if (!(maxOf(dV) <= 6)) failures.push(`Y3 元音段单字最大 ${metrics.onsetVowel.max}dB > 6`);

// ---------------- Y4：字间能量谷（纯人声，按实际 core 边界） ----------------
console.log('\n=== Y4 字间能量谷（纯人声母线，连续 5ms RMS / 1ms 步长） ===');
const gaps = [];
for (let k = 0; k + 1 < coreBounds.length; k += 1) gaps.push({ label: `${k}→${k + 1}`, a: coreBounds[k].end, b: coreBounds[k + 1].start, tail: false });
gaps.push({ label: '句尾', a: coreBounds.at(-1).end, b: voiceBus.length, tail: true });
for (const g of gaps) {
  const left = Math.sqrt(pow(voiceBus.subarray(Math.max(0, g.a - Math.round(0.1 * SR)), g.a)));
  const right = g.tail ? Infinity : Math.sqrt(pow(voiceBus.subarray(g.b, Math.min(voiceBus.length, g.b + Math.round(0.1 * SR)))));
  const ref = Math.min(left, right);
  const refDb = 20 * Math.log10(ref + 1e-12);
  let bestRun = 0, run = 0, deepest = -Infinity;
  for (let at = g.a; at + Math.round(0.005 * SR) <= g.b; at += Math.round(0.001 * SR)) {
    const v = 20 * Math.log10(Math.sqrt(pow(voiceBus.subarray(at, at + Math.round(0.005 * SR)))) + 1e-12);
    const depth = refDb - v;
    deepest = Math.max(deepest, depth);
    if (depth >= 15) { run += 1; bestRun = Math.max(bestRun, run); } else run = 0;
  }
  const gapMs = (g.b - g.a) / SR * 1000;
  const kind = g.tail ? '句尾' : gapMs < 30 ? '连唱' : gapMs < 80 ? '短间隔' : '正常间隔';
  metrics.valley.push({ label: g.label, kind, gapMs: +gapMs.toFixed(0), deepestDb: Number.isFinite(deepest) ? +deepest.toFixed(1) : 'inf', runMs: bestRun });
  console.log(`  ${g.label}（${kind}，间隔 ${gapMs.toFixed(0)}ms）：最深 ${Number.isFinite(deepest) ? deepest.toFixed(1) : '∞'}dB，连续达标 ${bestRun}ms`);
  if (bestRun < 20) failures.push(`Y4 ${g.label} 连续达标仅 ${bestRun}ms < 20ms`);
}
const worstRun = Math.min(...metrics.valley.map((v) => v.runMs));
metrics.valleyWorstRunMs = worstRun;
console.log(`  最短连续达标 ${worstRun}ms（要求 ≥20ms）`);

// ---------------- Y6：爆破定位（漏检 / 误检 / 定位偏差） ----------------
console.log('\n=== Y6 爆破定位（正向谱通量，10ms 窗 / 2.9ms 步长） ===');
let miss = 0, falseAlarm = 0, worstErr = 0, withBurst = 0;
for (const r of renders) {
  const y = r.coreSamples, u = r.unit.samples;
  const rel = burstRelease(u);
  if (!rel) { metrics.burst.push({ note: r.noteIndex, status: '源无爆破，不参与统计' }); console.log(`  第 ${r.noteIndex} 字：源无爆破事件，不参与统计`); continue; }
  withBurst += 1;
  const inverse = makeInverseMapper(r.timeMap, y.length, u.length);
  const mark = inverse(rel.at * SR) / SR;
  const { times, flux } = positiveFlux(y);
  const srcPeaks = fluxPeaks(u).map((p) => inverse(p.at * SR) / SR);
  // 输出侧取标注点 ±20ms 内**离标注最近**的局部峰（不是窗口内最强峰：源里同一段常有多个峰，
  // 取最强峰会把"另一个更响的峰"误记成定位偏差）；强度低于源峰值一半判为漏检。
  let best = -1, bestAt = NaN;
  for (let i = 1; i + 1 < flux.length; i += 1) {
    if (!(flux[i] >= flux[i - 1] && flux[i] > flux[i + 1])) continue;
    if (Math.abs(times[i] - mark) > 0.02) continue;
    if (Number.isNaN(bestAt) || Math.abs(times[i] - mark) < Math.abs(bestAt - mark)) { best = flux[i]; bestAt = times[i]; }
  }
  const detected = best >= 0.5 * rel.max;
  if (!detected) miss += 1;
  const errMs = detected ? Math.abs(bestAt - mark) * 1000 : NaN;
  if (detected) worstErr = Math.max(worstErr, errMs);
  // 误检：输出里强度 ≥ 源峰值一半、但离所有源峰（映射后）都超过 20ms 的通量峰。
  let fa = 0;
  for (let i = 1; i + 1 < flux.length; i += 1) {
    if (!(flux[i] >= flux[i - 1] && flux[i] > flux[i + 1])) continue;
    if (flux[i] < 0.5 * rel.max) continue;
    if (!srcPeaks.some((s) => Math.abs(s - times[i]) <= 0.02)) fa += 1;
  }
  falseAlarm += fa;
  metrics.burst.push({ note: r.noteIndex, markSec: +mark.toFixed(4), detected, errMs: detected ? +errMs.toFixed(1) : null, falseAlarms: fa, srcFlux: +rel.value.toFixed(3), outFlux: +best.toFixed(3) });
  console.log(`  第 ${r.noteIndex} 字：标注 ${mark.toFixed(3)}s，${detected ? `输出峰 ${bestAt.toFixed(3)}s，偏差 ${errMs.toFixed(1)}ms` : '漏检'}，误检 ${fa} 个（通量 源 ${rel.value.toFixed(3)} / 出 ${best.toFixed(3)}）`);
}
metrics.burst = { withBurst, miss, falseAlarm, worstErrMs: +worstErr.toFixed(1) };
console.log(`  有爆破的字 ${withBurst} 个：漏检 ${miss}，误检 ${falseAlarm}，最大定位偏差 ${worstErr.toFixed(1)}ms（要求 ≤10ms）`);
if (miss > 0) failures.push(`Y6 漏检 ${miss} 个`);
if (falseAlarm > 0) failures.push(`Y6 误检 ${falseAlarm} 个`);
if (!(worstErr <= 10)) failures.push(`Y6 最大定位偏差 ${metrics.burst.worstErrMs}ms > 10ms`);

// ---------------- 附：音高逐帧统计与分段 HNR ----------------
console.log('\n=== 附：真实素材音高逐帧统计（Y1 补报口径） ===');
console.log('  说明：原样拷贝的清音段本来就不该有固定音高，其逐帧 f0 只作诊断；门限只作用于重合成（浊音）段。');
let worstP95 = 0, worstCov = 1, worstOct = 0;
for (const r of renders) {
  const f = unitFeatures({ samples: r.coreSamples }, SR);
  const tm = r.timeMap || [];
  const inCopied = (center) => tm.some((g) => g.copied && center >= g.outStart && center < g.outEnd);
  const stat = (filter) => {
    const errs = []; let frames = 0, voiced = 0, octave = 0;
    for (let t = 0; t < f.voicedMask.length; t += 1) {
      const center = t * 256 + 512;
      if (!filter(center)) continue;
      frames += 1;
      if (f.voicedMask[t] !== 1 || !(f.f0Frames[t] > 0)) continue;
      voiced += 1;
      const e = 1200 * Math.log2(f.f0Frames[t] / r.targetHz);
      errs.push(Math.abs(e));
      if (Math.abs(e) > 600) octave += 1;
    }
    const sorted = [...errs].sort((a, b) => a - b);
    return {
      median: median(errs), p95: sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : NaN,
      cov: voiced / Math.max(1, frames), oct: octave / Math.max(1, voiced),
    };
  };
  const main = stat((c) => !inCopied(c)), copied = stat((c) => inCopied(c));
  worstP95 = Math.max(worstP95, main.p95); worstCov = Math.min(worstCov, main.cov); worstOct = Math.max(worstOct, main.oct);
  metrics.pitch.push({ note: r.noteIndex, medianCents: +main.median.toFixed(1), p95Cents: +main.p95.toFixed(1), voicedCoverage: +main.cov.toFixed(3), octaveRate: +main.oct.toFixed(3), copiedP95Cents: Number.isFinite(copied.p95) ? +copied.p95.toFixed(1) : null });
  console.log(`  第 ${r.noteIndex} 字：重合成段 中位 ${main.median.toFixed(1)} 音分，P95 ${main.p95.toFixed(1)} 音分，浊音覆盖 ${(main.cov * 100).toFixed(0)}%，八度错率 ${(main.oct * 100).toFixed(0)}%；拷贝段 P95 ${Number.isFinite(copied.p95) ? copied.p95.toFixed(1) : 'N/A'} 音分（诊断）`);
}
metrics.pitchWorstP95 = +worstP95.toFixed(1); metrics.pitchWorstCoverage = +worstCov.toFixed(3); metrics.pitchWorstOctave = +worstOct.toFixed(3);
console.log(`  最差 P95 ${worstP95.toFixed(1)} 音分，最低浊音覆盖 ${(worstCov * 100).toFixed(0)}%，最高八度错率 ${(worstOct * 100).toFixed(0)}%`);
// Y1 门禁按 `docs/验收标准-第3轮.md`：中位 ≤10 音分、八度错率 ≤5% 为硬门禁；
// 逐帧 P95 与浊音覆盖率是**补报项**（真实人声在清浊过渡帧上的逐帧测量本身就有几十音分的散布）。
const worstMedian = Math.max(...metrics.pitch.map((p) => p.medianCents));
metrics.pitchWorstMedian = worstMedian;
if (!(worstMedian <= 10)) failures.push(`Y1 中位 ${worstMedian} 音分 > 10`);
if (!(worstOct <= 0.05)) failures.push(`Y1 八度错率 ${metrics.pitchWorstOctave} > 0.05`);
if (worstP95 > 30) console.log(`  [提示] 逐帧 P95 ${worstP95.toFixed(1)} 音分（补报项，不作门禁）`);

console.log('\n=== 附：分段 HNR（Y2 补报口径：25dB 下限只用于稳定元音段） ===');
const hnrVowel = [], hnrVowelSrc = [], hnrCons = [];
for (const r of renders) {
  const y = r.coreSamples, u = r.unit.samples, tm = r.timeMap;
  const cEnd = tm && tm.length && tm[0].copied ? tm[0].outEnd : 0;
  const vEnd = tm && tm.length && tm[tm.length - 1].copied ? tm[tm.length - 1].outStart : y.length;
  const hv = hnrDb(y.subarray(cEnd, vEnd));
  // 源侧取同一段（按时间映射反查的源区间），用于算"下降了多少"。
  let sA = 0, sB = u.length;
  if (tm && tm.length) {
    const first = tm[0], last = tm[tm.length - 1];
    sA = Math.round(first.srcStart + (cEnd - first.outStart) * (first.srcEnd - first.srcStart) / Math.max(1, first.outEnd - first.outStart));
    sB = Math.round(last.srcStart + (vEnd - last.outStart) * (last.srcEnd - last.srcStart) / Math.max(1, last.outEnd - last.outStart));
  }
  const hs = hnrDb(u.subarray(Math.max(0, sA), Math.min(u.length, sB)));
  if (Number.isFinite(hv)) { hnrVowel.push(hv); if (Number.isFinite(hs)) hnrVowelSrc.push(hs); }
  if (cEnd >= 2048) { const hc = hnrDb(y.subarray(0, cEnd)); if (Number.isFinite(hc)) hnrCons.push(hc); }
}
metrics.hnrVowelMin = hnrVowel.length ? +Math.min(...hnrVowel).toFixed(2) : null;
metrics.hnrVowelSrcMedian = hnrVowelSrc.length ? +median(hnrVowelSrc).toFixed(2) : null;
metrics.hnrVowelDropMedian = hnrVowelSrc.length ? +(median(hnrVowel) - median(hnrVowelSrc)).toFixed(2) : null;
metrics.hnrConsonantMedian = hnrCons.length ? +median(hnrCons).toFixed(2) : null;
console.log(`  稳定元音段 HNR：输出最低 ${metrics.hnrVowelMin}dB / 中位 ${median(hnrVowel).toFixed(2)}dB，源中位 ${metrics.hnrVowelSrcMedian}dB，下降中位 ${metrics.hnrVowelDropMedian}dB（n=${hnrVowel.length}）`);
console.log(`  辅音段 HNR：中位 ${metrics.hnrConsonantMedian}dB（n=${hnrCons.length}，仅作诊断，不设下限）`);
if (metrics.hnrVowelDropMedian !== null && !(metrics.hnrVowelDropMedian >= -7)) failures.push(`Y2 元音段 HNR 下降 ${metrics.hnrVowelDropMedian}dB 超过 7dB`);

metrics.failures = failures; metrics.pass = failures.length === 0;
fs.writeFileSync(path.join(OUT, 'onset-metrics.json'), JSON.stringify(metrics, null, 2), 'utf8');
console.log('\n=== 结论 ===');
if (failures.length) { failures.forEach((f) => console.log(`  [FAIL] ${f}`)); process.exitCode = 1; }
else console.log('  全部通过');
console.log('  报告：output/web/onset-metrics.json');
