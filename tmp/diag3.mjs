// 临时诊断：第 7 字（全程浊音）起音谱形失配的根因。
import fs from 'node:fs';
import path from 'node:path';
import { decodeWav, stft } from '../src/core/voice/dsp.js';
import { segmentTake, unitFeatures } from '../src/core/analyze.mjs';
import { matchUnits } from '../src/core/match.mjs';
import { renderSyllable } from '../src/core/tune.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SR = 22050;
const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];
const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);
const pow = (x) => x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length);
const BOUNDARIES = [0.35, 1.20, 1.63, 2.22, 2.95, 3.58, 4.45, 5.13, 5.60];
const PENTA = [64, 67, 69, 72, 74];
const src = load(path.join(ROOT, 'samples/web/seg-48-54.wav'));
const seg = segmentTake(src, SR, { takeId: 'web1', expectedCount: 8, boundaries: BOUNDARIES });
const units = seg.units;
for (const u of units) {
  const med = u.f0Median; if (!(med > 0)) continue;
  for (let t = 0; t < u.f0Frames.length; t += 1) {
    if (u.voicedMask[t] !== 1) continue;
    const f = u.f0Frames[t];
    if (f > med * 1.5 || f < med / 1.5) { u.f0Frames[t] = 0; u.voicedMask[t] = 0; }
  }
}
const notes = units.map((u) => {
  let best = PENTA[0], bestD = Infinity;
  for (const m of PENTA) { const d = Math.abs(1200 * Math.log2(u.f0Median / midiToHz(m))); if (d < bestD) { bestD = d; best = m; } }
  return { midi: best };
});
const beatSec = 60 / 90;
const song = { bpm: 90, totalBeats: 8 * 0.9, notes: notes.map((n, k) => ({ midi: n.midi, startBeat: k * 0.9, durBeat: 0.66 })), sampleRate: SR };
const matched = matchUnits({ web1: units }, { contractVersion: 'v2', bpm: 90, notes: song.notes }, { bpm: 90, maxShiftSemitones: 9 });

function profile(x) {
  const centres = [250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000];
  const st = stft(x, { frame: 1024, hop: 512 });
  const e = new Float64Array(centres.length); let all = 0;
  for (const { re, im } of st.frames) for (let k = 1; k < 512; k += 1) {
    const hz = (k * SR) / 1024, p = re[k] * re[k] + im[k] * im[k];
    if (hz >= 200 && hz <= 10000) all += p;
    for (let b = 0; b < centres.length; b += 1) if (hz >= centres[b] / 2 ** (1 / 6) && hz < centres[b] * 2 ** (1 / 6)) e[b] += p;
  }
  return { centres, db: Array.from(e, (v) => 10 * Math.log10(v / (all + 1e-20) + 1e-20)), all };
}

const TARGET = Number(process.argv[2] ?? 7);
for (const a of matched.assignments) {
  if (a.noteIndex !== TARGET) continue;
  const note = song.notes[a.noteIndex], unit = units[a.unitIndex];
  const res = renderSyllable(unit, midiToHz(note.midi), note.durBeat * beatSec, SR, { engine: 'vocoder2' });
  const y = res.coreSamples, u = unit.samples;
  console.log(`单元 ${a.unitIndex}：${(u.length / SR * 1000).toFixed(0)}ms → 输出 ${(y.length / SR * 1000).toFixed(0)}ms`);
  console.log('timeMap:', JSON.stringify(res.timeMap));
  console.log('源前 64ms RMS:', (20 * Math.log10(Math.sqrt(pow(u.subarray(0, Math.round(0.064 * SR)))) + 1e-12)).toFixed(1), 'dBFS；整段 RMS', (20 * Math.log10(Math.sqrt(pow(u)) + 1e-12)).toFixed(1));
  console.log('输出前 60ms RMS:', (20 * Math.log10(Math.sqrt(pow(y.subarray(0, Math.round(0.06 * SR)))) + 1e-12)).toFixed(1), 'dBFS；整段 RMS', (20 * Math.log10(Math.sqrt(pow(y)) + 1e-12)).toFixed(1));
  const map = (n) => { for (const g of res.timeMap) if (n < g.outEnd) { const f = (n - g.outStart) / Math.max(1, g.outEnd - g.outStart); return g.srcStart + f * (g.srcEnd - g.srcStart); } return res.timeMap.at(-1).srcEnd; };
  const sOn = u.subarray(Math.round(map(0)), Math.round(map(0.06 * SR)));
  const yOn = y.subarray(0, Math.round(0.06 * SR));
  const ps = profile(sOn), py = profile(yOn);
  console.log('带(Hz)   源起音   输出起音    Δ');
  ps.centres.forEach((c, i) => console.log(`  ${String(c).padStart(5)}  ${ps.db[i].toFixed(1).padStart(7)}  ${py.db[i].toFixed(1).padStart(7)}  ${(py.db[i] - ps.db[i]).toFixed(1).padStart(6)}`));
  const peaks = (seg, label) => {
    const st = stft(seg, { frame: 1024, hop: 512 });
    const f = st.frames[0];
    const mag = [];
    for (let k = 1; k < 512; k += 1) mag.push([Math.hypot(f.re[k], f.im[k]), k * SR / 1024]);
    mag.sort((a, b) => b[0] - a[0]);
    console.log(`${label} 前 12 强谱峰:`, mag.slice(0, 12).map(([m, hz]) => `${hz.toFixed(0)}Hz(${(20 * Math.log10(m / mag[0][0] + 1e-12)).toFixed(1)})`).join(' '));
  };
  peaks(sOn, '源');
  peaks(yOn, '输出');
  // 源逐帧能量与 f0
  console.log('源前 8 帧（每帧 256 点）：能量(dB) / f0 / 浊音');
  for (let t = 0; t < 8; t += 1) {
    const s = u.subarray(t * 256, t * 256 + 1024);
    console.log(`  帧${t}: ${(10 * Math.log10(pow(s) + 1e-20)).toFixed(1)}dB  f0=${unit.f0Frames[t].toFixed(1)}  v=${unit.voicedMask[t]}  瞬态=${unit.transientMask[t]}`);
  }
}
