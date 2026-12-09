// 职责：端到端跑通「读素材 → 切分 → 匹配 → 变调 → 拼装 → 出 WAV 与报告」。
// 决策：测试用真值边界（秒）切分，先把匹配与调音的问题与切分问题隔离开。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, peak } from '../core/voice/dsp.js';
import { segmentTake } from '../core/analyze.mjs';
import { matchUnits } from '../core/match.mjs';
import { makeTimbreProbe } from '../core/timbre.mjs';
import { renderSyllable } from '../core/tune.mjs';
import { renderSong } from '../core/render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const TEST = path.join(ROOT, 'samples', 'test');
const OUT = path.join(ROOT, 'output', 'match-tune');
const SR = 22050;

const readWav = (p) => decodeWav(new Uint8Array(fs.readFileSync(p)));
const writeWav = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, encodeWav([data], SR)); };
const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

const truth = JSON.parse(fs.readFileSync(path.join(TEST, 'truth.json'), 'utf8'));
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'stems'), { recursive: true });

console.log('=== 1. 读入 take 并切分（真值边界） ===');
const unitsByTake = {};
for (const take of truth.takes) {
  const wav = readWav(path.join(ROOT, take.file));
  const mono = wav.channels[0];
  const seg = segmentTake(mono, wav.sampleRate, {
    takeId: take.id, expectedCount: truth.boundaries.length - 1, boundaries: truth.boundaries,
  });
  if (!seg.ok) { console.error(`  ${take.id} 切分失败：${seg.code} ${seg.message}`); process.exit(1); }
  unitsByTake[take.id] = seg.units;
  console.log(`  ${take.id}: ${seg.units.length} 段，中位音高 ${seg.units.map(u => u.f0Median.toFixed(0)).join(' / ')} Hz`);
}

console.log('\n=== 2. 匹配（按字序、硬过滤、覆盖约束） ===');
const beatSec = 60 / truth.bpm;
const melody = {
  contractVersion: 'v2', bpm: truth.bpm, lyric: truth.lyric,
  notes: truth.song.notes.map(n => ({ midi: n.midi, startBeat: n.startSec / beatSec, durBeat: n.durSec / beatSec })),
};
const matched = matchUnits(unitsByTake, melody, {
  bpm: truth.bpm,
  maxShiftSemitones: 9,
  // 音色可行性探针：过不了参考距离门禁的候选直接剔除，避免"指标不合格的单元被选中"。
  timbreProbe: makeTimbreProbe({
    truth,
    sampleRate: SR,
    gateDb: 14.0,
    resynth: (unit, hz, durSec, sr) => renderSyllable(unit, hz, durSec, sr, { engine: 'vocoder2' }),
  }),
  timbreTopK: 4,
});
if (!matched.ok) { console.error(`  匹配失败：${matched.code} ${matched.message}`); process.exit(1); }
matched.assignments.forEach((a) => {
  const note = melody.notes[a.noteIndex];
  console.log(`  第 ${a.noteIndex} 个字：${a.takeId} 的第 ${a.unitIndex} 段 → ${note.midi}（${midiToHz(note.midi).toFixed(1)}Hz），变调 ${a.shiftSemitones.toFixed(1)} 半音`);
});
console.log(`  总代价 ${matched.totalCost.toFixed(2)}，搜索节点 ${matched.stats.nodes}`);

console.log('\n=== 3. 逐音节变调 ===');
const stems = [];
const pitchErrors = [];
for (const a of matched.assignments) {
  const note = melody.notes[a.noteIndex];
  const unit = unitsByTake[a.takeId][a.unitIndex];
  const targetHz = midiToHz(note.midi);
  const durSec = note.durBeat * beatSec;
  const res = renderSyllable(unit, targetHz, durSec, SR, { engine: 'vocoder2' });
  if (!res.ok) { console.error(`  第 ${a.noteIndex} 音渲染失败：${res.code} ${res.message}`); process.exit(1); }
  stems.push({ noteIndex: a.noteIndex, samples: res.signal });
  pitchErrors.push(+res.pitchErrorCents.toFixed(2));
  writeWav(path.join(OUT, 'stems', `src-${a.noteIndex}.wav`), unit.samples);
  writeWav(path.join(OUT, 'stems', `core-${a.noteIndex}.wav`), res.coreSamples);
  console.log(`  第 ${a.noteIndex} 音：校正 ${res.corrections} 次，残差 ${res.pitchErrorCents.toFixed(2)} 音分`);
}

console.log('\n=== 4. 拼装 ===');
const song = {
  bpm: truth.bpm,
  totalBeats: truth.song.totalBeats,
  notes: melody.notes,
  sampleRate: SR,
};
const rendered = renderSong(matched.assignments, stems, song, { sampleRate: SR });
const outFile = path.join(OUT, 'final.wav');
writeWav(outFile, rendered.mix);
console.log(`  成品 ${path.relative(ROOT, outFile)}，${(rendered.mix.length / SR).toFixed(2)}s，峰值 ${peak(rendered.mix).toFixed(3)}`);

const report = {
  generatedAt: new Date().toISOString(),
  contractVersion: 'v2',
  sampleRate: SR,
  song,
  truth,
  assignments: matched.assignments,
  totalCost: matched.totalCost,
  stats: matched.stats,
  pitchErrorsCents: pitchErrors,
  stems: matched.assignments.map((a) => ({
    noteIndex: a.noteIndex, takeId: a.takeId, unitIndex: a.unitIndex,
    srcF0: +unitsByTake[a.takeId][a.unitIndex].f0Median.toFixed(2),
    targetHz: +midiToHz(melody.notes[a.noteIndex].midi).toFixed(2),
    startSec: +(melody.notes[a.noteIndex].startBeat * beatSec).toFixed(4),
    durSec: +(melody.notes[a.noteIndex].durBeat * beatSec).toFixed(4),
    source: `stems/src-${a.noteIndex}.wav`, core: `stems/core-${a.noteIndex}.wav`,
  })),
  final: 'final.wav',
  score: rendered.score,
};
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
console.log('\n完成：output/match-tune/{final.wav, stems/, report.json}');
