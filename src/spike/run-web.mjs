// 职责：真实人声的整句管线——手工切 8 段 → 按字序匹配 → 变调 → 拼装 → 调音，产出成品 WAV。
// 说明：真实歌曲没有"真值歌词"，目标旋律由各单元自身音高量化到五声音阶得到（音高改变最小、结果可听）。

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
const WEB = path.join(ROOT, 'samples', 'web');
const OUT = path.join(ROOT, 'output', 'web');
const SR = 22050;
const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

// 手工边界（秒）：由能量谷确定，每段落在 80~900ms 内。
const BOUNDARIES = [0.35, 1.20, 1.63, 2.22, 2.95, 3.58, 4.45, 5.13, 5.60];
// E 小调五声（E4 G4 A4 C5 D5），让变调幅度尽量小。
const PENTA = [64, 67, 69, 72, 74];

const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];
const wav = decodeWav(new Uint8Array(fs.readFileSync(path.join(WEB, 'seg-48-54.wav'))));
const src = wav.channels[0];

const seg = segmentTake(src, SR, { takeId: 'web1', expectedCount: 8, boundaries: BOUNDARIES });
if (seg.ok === false) { console.error('切分失败：', seg.code, seg.message); process.exit(1); }
const units = seg.units;
// 真实人声会出现 f0 倍频误判：把偏离中位超过 1.5 倍的浊音帧清掉，避免匹配被逐帧门限拒绝。
for (const u of units) {
  const med = u.f0Median;
  if (!(med > 0)) continue;
  for (let t = 0; t < u.f0Frames.length; t += 1) {
    if (u.voicedMask[t] !== 1) continue;
    const f = u.f0Frames[t];
    if (f > med * 1.5 || f < med / 1.5) { u.f0Frames[t] = 0; u.voicedMask[t] = 0; }
  }
}
units.forEach((u, i) => console.log(`  第 ${i} 段：${u.startSample / SR}s~${u.endSample / SR}s，f0 ${u.f0Median.toFixed(1)}Hz`));

// 逐单元量化到最近的五声音级
const notes = units.map((u) => {
  let best = PENTA[0], bestD = Infinity;
  for (const m of PENTA) {
    const d = Math.abs(1200 * Math.log2(u.f0Median / midiToHz(m)));
    if (d < bestD) { bestD = d; best = m; }
  }
  return { midi: best, shift: 12 * Math.log2(midiToHz(best) / u.f0Median) };
});
console.log('  目标旋律：', notes.map((n) => n.midi).join(' '), '（变调半音：', notes.map((n) => n.shift.toFixed(1)).join(' '), '）');
if (notes.some((n) => Math.abs(n.shift) > 6)) { console.error('变调超过 6 半音，换旋律或换素材'); process.exit(1); }

const beatSec = 60 / 90;
const song = {
  bpm: 90,
  totalBeats: 8 * 0.9,
  notes: notes.map((n, k) => ({ midi: n.midi, startBeat: k * 0.9, durBeat: 0.66 })),
  sampleRate: SR,
};
const melody = { contractVersion: 'v2', bpm: 90, notes: song.notes };

const matched = matchUnits({ web1: units }, melody, { bpm: 90, maxShiftSemitones: 9 });
if (matched.ok === false) { console.error('匹配失败：', matched.code, matched.message); process.exit(1); }

const stems = [];
const rows = [];
for (const a of matched.assignments) {
  const note = melody.notes[a.noteIndex];
  const unit = units[a.unitIndex];
  const target = midiToHz(note.midi);
  const dur = note.durBeat * beatSec;
  const res = renderSyllable(unit, target, dur, SR, { engine: 'vocoder2' });
  if (res.ok === false) { console.error(`第 ${a.noteIndex} 音失败：`, res.code, res.message); process.exit(1); }
  stems.push({ noteIndex: a.noteIndex, samples: res.signal });
  const measured = unitFeatures({ samples: res.coreSamples }, SR).f0Median || 0;
  rows.push({
    noteIndex: a.noteIndex, target: +target.toFixed(1), measured: +measured.toFixed(1),
    errCents: measured ? +(1200 * Math.log2(measured / target)).toFixed(1) : null,
    corrections: res.corrections,
  });
  fs.mkdirSync(path.join(OUT, 'stems'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'stems', `core-${a.noteIndex}.wav`), encodeWav([res.coreSamples], SR));
}

const rendered = renderSong(matched.assignments, stems, song, { sampleRate: SR, droneGain: 0, voiceGain: 0.8 });
fs.writeFileSync(path.join(OUT, 'final-real-dry.wav'), encodeWav([rendered.mix], SR));
const polished = tuneStem(rendered.mix, SR, { reverb: true });
if (polished.ok === false) { console.error('调音失败：', polished.code, polished.message); process.exit(1); }
fs.writeFileSync(path.join(OUT, 'final-real.wav'), encodeWav([polished.signal], SR));

console.log('\n=== 结果 ===');
rows.forEach((r) => console.log(`  第 ${r.noteIndex} 字：目标 ${r.target}Hz，实测 ${r.measured}Hz（${r.errCents} 音分），校正 ${r.corrections} 次`));
const errs = rows.map((r) => Math.abs(r.errCents)).filter(Number.isFinite);
console.log(`  音高绝对误差：中位 ${errs.sort((a, b) => a - b)[errs.length >> 1]} 音分，最大 ${Math.max(...errs)} 音分`);
console.log(`  成品：output/web/final-real.wav（${(polished.signal.length / SR).toFixed(2)}s，峰值 ${peak(polished.signal).toFixed(3)}）`);
console.log(`  干声：output/web/final-real-dry.wav（峰值 ${peak(rendered.mix).toFixed(3)}）`);

fs.writeFileSync(path.join(OUT, 'report-real.json'), JSON.stringify({
  generatedAt: new Date().toISOString(),
  source: 'samples/web/seg-48-54.wav',
  boundaries: BOUNDARIES,
  rows,
  song,
  stems: matched.assignments,
  files: { polished: 'final-real.wav', dry: 'final-real-dry.wav' },
}, null, 2), 'utf8');
