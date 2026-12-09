// 职责：从任意访谈录音里自动找一段 8 字可切分的窗口，量化成五声音阶并生成一首歌（用于多音源横向对比）。
// 用法：node run-web-auto.mjs <名字> <wav 路径>

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, peak } from '../core/voice/dsp.js';
import { segmentTake, unitFeatures } from '../core/analyze.mjs';
import { matchUnits } from '../core/match.mjs';
import { renderSyllable, tuneStem } from '../core/tune.mjs';
import { renderSong } from '../core/render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'output', 'web');
const PENTA_HI = [64, 67, 69, 72, 74]; // E4 G4 A4 C5 D5
const PENTA_LO = [52, 55, 57, 60, 62]; // E3 G3 A3 C4 D4

/** 清掉 f0 倍频误判（偏离中位超过 1.5 倍的浊音帧）。 */
function cleanUnits(units) {
  for (const u of units) {
    const med = u.f0Median;
    if (!(med > 0)) continue;
    for (let t = 0; t < u.f0Frames.length; t += 1) {
      if (u.voicedMask[t] !== 1) continue;
      const f = u.f0Frames[t];
      if (f > med * 1.5 || f < med / 1.5) { u.f0Frames[t] = 0; u.voicedMask[t] = 0; }
    }
  }
  return units;
}
const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

const [name, wavPath] = process.argv.slice(2);

/** 坏单元（浊音比过低/无基频）用最近的可用单元替换，保留 index 以便按字序匹配。 */
function repairUnits(units) {
  const good = (u) => u.f0Median > 0 && u.voicedMask.reduce((a, b) => a + b, 0) / u.voicedMask.length >= 0.4;
  const ok = units.map((u) => good(u));
  if (ok.every(Boolean)) return units;
  for (let i = 0; i < units.length; i += 1) {
    if (ok[i]) continue;
    let src = -1;
    for (let d = 1; d < units.length; d += 1) {
      if (i - d >= 0 && ok[i - d]) { src = i - d; break; }
      if (i + d < units.length && ok[i + d]) { src = i + d; break; }
    }
    if (src < 0) continue;
    const base = units[src];
    units[i] = { ...base, index: i, samples: base.samples };
    ok[i] = true;
  }
  return units;
}
if (!name || !wavPath) { console.error('用法: node run-web-auto.mjs <名字> <wav>'); process.exit(2); }

const wav = decodeWav(new Uint8Array(fs.readFileSync(wavPath)));
const SR = wav.sampleRate;
const src = wav.channels[0];
const WIN = 6, HOP = 1.5;

function tryWindow(start) {
  const a = Math.round(start * SR), b = Math.min(src.length, a + WIN * SR);
  if (b - a < WIN * SR) return null;
  const win = src.subarray(a, b);
  const seg = segmentTake(win, SR, { takeId: 'auto', expectedCount: 8 });
  if (seg.ok === false) return null;
  const units = repairUnits(cleanUnits(seg.units));
  // f0 离群清理
  for (const u of units) {
    const med = u.f0Median;
    if (!(med > 0)) continue;
    for (let t = 0; t < u.f0Frames.length; t += 1) {
      if (u.voicedMask[t] !== 1) continue;
      const f = u.f0Frames[t];
      if (f > med * 1.5 || f < med / 1.5) { u.f0Frames[t] = 0; u.voicedMask[t] = 0; }
    }
  }
  if (units.filter((u) => u.f0Median > 0).length < 8) return null;
  return { units, start };
}

console.log(`=== ${name}：扫描窗口 ===`);
let found = null;
for (let s = 0; s + WIN <= src.length / SR; s += HOP) {
  const r = tryWindow(s);
  if (r) { found = r; console.log(`  命中 ${s.toFixed(1)}s`); break; }
}
if (!found) {
  // 回退：取最响的 6s 窗口，用等分网格 + 能量谷微调切 8 段
  let bestStart = 0, bestRms = -1;
  for (let s = 0; s + WIN <= src.length / SR; s += HOP) {
    const a = Math.round(s * SR); let e = 0;
    for (let i = 0; i < WIN * SR; i += 1) e += src[a + i] * src[a + i];
    const r = Math.sqrt(e / (WIN * SR));
    if (r > bestRms) { bestRms = r; bestStart = s; }
  }
  const a0 = Math.round(bestStart * SR);
  const win = src.subarray(a0, a0 + WIN * SR);
  const bounds = dpBounds(win, SR);
  if (!bounds) { console.error('  回退切分无解'); process.exit(1); }
  const seg = segmentTake(win, SR, { takeId: 'auto', expectedCount: 8, boundaries: bounds });
  if (seg.ok === false) { console.error('  回退切分也失败：', seg.message); process.exit(1); }
  found = { units: repairUnits(cleanUnits(seg.units)), start: bestStart };
  console.log('  回退切分命中 ' + bestStart.toFixed(1) + 's');
}

/** 回退：动态规划切 8 段，段长 0.40~0.88s，切点落在能量谷。 */
function dpBounds(win, sr) {
  const hop = Math.round(0.01 * sr);
  const env = [];
  for (let off = 0; off + hop <= win.length; off += hop) {
    let e = 0;
    for (let i = 0; i < hop; i += 1) e += win[off + i] * win[off + i];
    env.push(Math.sqrt(e / hop));
  }
  const L = Math.min(600, env.length - 1);
  const K = 8, MIN = 40, MAX = 88;
  const dp = Array.from({ length: K + 1 }, () => new Float64Array(L + 1).fill(Infinity));
  const pre = Array.from({ length: K + 1 }, () => new Int32Array(L + 1).fill(-1));
  dp[0][0] = 0;
  for (let k = 1; k <= K; k += 1) {
    for (let p = MIN; p <= L; p += 1) {
      for (let q = p - MIN; q >= Math.max(0, p - MAX); q -= 1) {
        if (dp[k - 1][q] === Infinity) continue;
        const c = dp[k - 1][q] + env[Math.min(env.length - 1, p)];
        if (c < dp[k][p]) { dp[k][p] = c; pre[k][p] = q; }
      }
    }
  }
  if (dp[K][L] === Infinity) return null;
  const cuts = [];
  let p = L;
  for (let k = K; k >= 1; k -= 1) { cuts.push(p); p = pre[k][p]; }
  cuts.push(0);
  cuts.reverse();
  return cuts.map((c) => +(c * 0.01).toFixed(2));
}
const { units } = found;
const f0s = units.map((u) => u.f0Median).filter((v) => v > 0).sort((a, b) => a - b);
const medF0 = f0s[f0s.length >> 1] || 220;
const PENTA = Math.abs(Math.log2(medF0 / 440)) < Math.abs(Math.log2(medF0 / 220)) ? PENTA_HI : PENTA_LO;
console.log('  中位 f0 ' + medF0.toFixed(0) + 'Hz，选 ' + (PENTA === PENTA_HI ? '高音区' : '低音区') + ' 五声');
const notes = units.map((u) => {
  let best = PENTA[0], bd = Infinity;
  for (const m of PENTA) {
    const d = Math.abs(1200 * Math.log2(u.f0Median / midiToHz(m)));
    if (d < bd) { bd = d; best = m; }
  }
  return best;
});
console.log('  目标旋律：', notes.join(' '));

const beatSec = 60 / 90;
const song = {
  bpm: 90, totalBeats: 8 * 0.9,
  notes: notes.map((m, k) => ({ midi: m, startBeat: k * 0.9, durBeat: 0.75 })),
  sampleRate: SR,
};
const melody = { contractVersion: 'v2', bpm: 90, notes: song.notes };
const matched = matchUnits({ auto: units }, melody, { bpm: 90, maxShiftSemitones: 9 });
if (matched.ok === false) { console.error('  匹配失败：', matched.code, matched.message); process.exit(1); }

const stems = [];
const rows = [];
for (const a of matched.assignments) {
  const note = melody.notes[a.noteIndex];
  const unit = units[a.unitIndex];
  const target = midiToHz(note.midi);
  const res = renderSyllable(unit, target, note.durBeat * beatSec, SR, { engine: 'vocoder2' });
  if (res.ok === false) { console.error(`  第 ${a.noteIndex} 音失败：`, res.code, res.message); process.exit(1); }
  stems.push({ noteIndex: a.noteIndex, samples: res.signal });
  const measured = unitFeatures({ samples: res.coreSamples }, SR).f0Median || 0;
  rows.push({ noteIndex: a.noteIndex, target: +target.toFixed(1), errCents: measured ? +(1200 * Math.log2(measured / target)).toFixed(1) : null });
}
const rendered = renderSong(matched.assignments, stems, song, { sampleRate: SR, droneGain: 0, voiceGain: 0.8 });
const polished = tuneStem(rendered.mix, SR, { reverb: true });
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, `song-${name}.wav`), encodeWav([polished.ok ? polished.signal : rendered.mix], SR));
fs.writeFileSync(path.join(OUT, `song-${name}-dry.wav`), encodeWav([rendered.mix], SR));
const errs = rows.map((r) => Math.abs(r.errCents)).filter(Number.isFinite).sort((a, b) => a - b);
fs.writeFileSync(path.join(OUT, `song-${name}.json`), JSON.stringify({ name, source: wavPath, start: found.start, notes, rows, medErr: errs[errs.length >> 1], maxErr: errs.at(-1) }, null, 2), 'utf8');
console.log(`  音高误差 中位 ${errs[errs.length >> 1]} / 最大 ${errs.at(-1)} 音分`);
console.log(`  成品 output/web/song-${name}.wav（峰值 ${peak(polished.ok ? polished.signal : rendered.mix).toFixed(3)}）`);
