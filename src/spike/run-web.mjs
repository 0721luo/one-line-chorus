// 职责：真实人声的整句管线——手工切 8 段 → 按字序匹配 → 变调 → 拼装 → 调音，产出成品 WAV。
// 环境变量：WEB_SRC（源文件名，默认 seg-48-54.wav）、WEB_OUT（产物标签）、WEB_DENOISE=1 先过噪声门。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, peak } from '../core/voice/dsp.js';
import { segmentTake, unitFeatures } from '../core/analyze.mjs';
import { matchUnits } from '../core/match.mjs';
import { renderSyllable, tuneStem } from '../core/tune.mjs';
import { renderSong } from '../core/render.mjs';
import { denoise } from '../core/voice/denoise.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const WEB = path.join(ROOT, 'samples', 'web');
const OUT = path.join(ROOT, 'output', 'web');
const SR = 22050;
const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

const SRC_NAME = process.env.WEB_SRC || 'seg-48-54.wav';
const OUT_TAG = process.env.WEB_OUT || 'real';
const USE_DENOISE = process.env.WEB_DENOISE === '1';

const wav = decodeWav(new Uint8Array(fs.readFileSync(path.join(WEB, SRC_NAME))));
let src = wav.channels[0];
if (USE_DENOISE) {
  const d = denoise(src, SR);
  if (d.ok === false) { console.error('降噪失败：', d.message); process.exit(1); }
  src = d.signal;
  console.log('  降噪：', JSON.stringify(d.stats));
}

// 手工边界（秒）：由能量谷确定，每段落在 80~900ms 内。
const BOUNDARIES = [0.35, 1.20, 1.63, 2.22, 2.95, 3.58, 4.45, 5.13, 5.60];
// E 小调五声（E4 G4 A4 C5 D5），让变调幅度尽量小。
const PENTA = [64, 67, 69, 72, 74];

const seg = segmentTake(src, SR, { takeId: 'web1', expectedCount: 8, boundaries: BOUNDARIES });
if (seg.ok === false) { console.error('切分失败：', seg.code, seg.message); process.exit(1); }
const units = seg.units;
// 真实人声会出现 f0 倍频误判：把偏离中位超过 1.5 倍的浊音帧清掉。
for (const u of units) {
  const med = u.f0Median;
  if (!(med > 0)) continue;
  for (let t = 0; t < u.f0Frames.length; t += 1) {
    if (u.voicedMask[t] !== 1) continue;
    const f = u.f0Frames[t];
    if (f > med * 1.5 || f < med / 1.5) { u.f0Frames[t] = 0; u.voicedMask[t] = 0; }
  }
}
units.forEach((u, i) => console.log(`  第 ${i} 段：${(u.startSample / SR).toFixed(2)}s~${(u.endSample / SR).toFixed(2)}s，f0 ${u.f0Median.toFixed(1)}Hz`));

// 坏单元（无基频/浊音比过低）用最近的可用单元替换，保证按字序仍能匹配。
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
    console.log(`  第 ${i} 段无效，用第 ${s} 段替换`);
  }
}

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
  fs.writeFileSync(path.join(OUT, 'stems', `core-${OUT_TAG}-${a.noteIndex}.wav`), encodeWav([res.coreSamples], SR));
}

const rendered = renderSong(matched.assignments, stems, song, { sampleRate: SR, droneGain: 0, voiceGain: 0.8 });
fs.writeFileSync(path.join(OUT, 'final-' + OUT_TAG + '-dry.wav'), encodeWav([rendered.mix], SR));
const polished = tuneStem(rendered.mix, SR, { reverb: true });
if (polished.ok === false) { console.error('调音失败：', polished.code, polished.message); process.exit(1); }
fs.writeFileSync(path.join(OUT, 'final-' + OUT_TAG + '.wav'), encodeWav([polished.signal], SR));

console.log('\n=== 结果 ===');
rows.forEach((r) => console.log(`  第 ${r.noteIndex} 字：目标 ${r.target}Hz，实测 ${r.measured}Hz（${r.errCents} 音分），校正 ${r.corrections} 次`));
const errs = rows.map((r) => Math.abs(r.errCents)).filter(Number.isFinite).sort((a, b) => a - b);
console.log(`  音高绝对误差：中位 ${errs[errs.length >> 1]} 音分，最大 ${errs.at(-1)} 音分`);
console.log(`  成品：output/web/final-${OUT_TAG}.wav（${(polished.signal.length / SR).toFixed(2)}s，峰值 ${peak(polished.signal).toFixed(3)}）`);

fs.writeFileSync(path.join(OUT, 'report-' + OUT_TAG + '.json'), JSON.stringify({
  generatedAt: new Date().toISOString(),
  source: 'samples/web/' + SRC_NAME,
  denoised: USE_DENOISE,
  boundaries: BOUNDARIES,
  rows,
  song,
  stems: matched.assignments,
  files: { polished: 'final-' + OUT_TAG + '.wav', dry: 'final-' + OUT_TAG + '-dry.wav' },
}, null, 2), 'utf8');
