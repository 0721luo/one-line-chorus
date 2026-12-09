// 职责：生成测试素材——合成元音旋律、4 个"不同歌手"的 take、5 组校准对照。
// 决策：全部用加法合成直接给出已知 f0 与共振峰，不经过 PSOLA，避免与系统共享伪影。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWav } from '../core/voice/dsp.js';
import { synthVowel } from '../core/voice/synth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'samples', 'test');
const SR = 22050;
const BPM = 90;
const BEAT = 60 / BPM;
const NOTES = [69, 72, 74, 72, 69, 67, 69, 69];
const SYL = 0.55;
const GAP = 0.05;
const VOWELS = ['a', 'e', 'i', 'o', 'u', 'a', 'e', 'i'];
const TRANSPOSE = [-5, -2, 2, 5];

const FORM = {
  a: [[800, 180, 1.0], [1200, 220, 0.6], [2600, 260, 0.3]],
  e: [[500, 160, 1.0], [1800, 210, 0.5], [2500, 250, 0.3]],
  i: [[300, 150, 1.0], [2300, 210, 0.5], [3000, 250, 0.3]],
  o: [[500, 170, 1.0], [900, 210, 0.6], [2400, 250, 0.3]],
  u: [[350, 150, 1.0], [800, 180, 0.5], [2300, 250, 0.3]],
};

const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

function writeWav(file, samples, sr = SR) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, encodeWav([samples], sr));
  return file;
}

/** 把 8 个音节铺成一条 take。 */
function renderTake(transposeSemitones) {
  const total = Math.round((NOTES.length * (SYL + GAP)) * SR);
  const out = new Float32Array(total);
  const ratio = 2 ** (transposeSemitones / 12);
  NOTES.forEach((note, k) => {
    const f0 = midiToHz(note) * ratio;
    const syl = synthVowel({ f0, durSec: SYL, formants: FORM[VOWELS[k]], formantScale: ratio });
    const at = Math.round(k * (SYL + GAP) * SR);
    for (let i = 0; i < syl.length && at + i < total; i += 1) out[at + i] += syl[i];
  });
  return out;
}

/** 与系统同源的合成器（Vocaloid 式重合成），供对照组使用。 */
async function vocodeShift(samples, targetHz, sr = SR) {
  const { unitFeatures } = await import('../core/analyze.mjs');
  const { resynthesize2 } = await import('../core/voice/vocoder2.mjs');
  const unit = unitFeatures({ samples }, sr);
  if (unit.ok === false) throw new Error(`对照合成失败：${unit.message}`);
  const r = resynthesize2(unit, targetHz, samples.length / sr, sr);
  if (!r.ok) throw new Error(`对照合成失败：${r.message}`);
  return r.signal;
}

function meanAbsDiff(x) {
  let s = 0;
  for (let i = 1; i < x.length; i += 1) s += Math.abs(x[i] - x[i - 1]);
  return s / Math.max(1, x.length - 1);
}

console.log('=== 生成测试素材 ===');
fs.rmSync(OUT, { recursive: true, force: true });

const boundaries = [];
for (let k = 0; k <= NOTES.length; k += 1) boundaries.push(+(k * (SYL + GAP)).toFixed(3));
boundaries[boundaries.length - 1] = +(NOTES.length * (SYL + GAP)).toFixed(3);

const takes = [];
TRANSPOSE.forEach((semis, i) => {
  const id = `u${i + 1}`;
  const file = writeWav(path.join(OUT, 'takes', `${id}.wav`), renderTake(semis));
  takes.push({ id, transposeSemitones: semis, file: path.relative(ROOT, file) });
  console.log(`  take ${id}: 移调 ${semis >= 0 ? '+' : ''}${semis} 半音`);
});
writeWav(path.join(OUT, 'melody.wav'), renderTake(0));

const song = {
  contractVersion: 'v2',
  bpm: BPM,
  lyric: '我们一起唱这首歌',
  notes: NOTES.map((midi, k) => ({ midi, startSec: +(k * (SYL + GAP)).toFixed(4), durSec: SYL })),
  totalBeats: NOTES.length * (SYL + GAP) / BEAT,
};

const truth = {
  generatedAt: new Date().toISOString(),
  sampleRate: SR,
  bpm: BPM,
  syllableSeconds: SYL,
  gapSeconds: GAP,
  boundaries,
  takes,
  song,
  syllableF0You: NOTES.map((midi) => +midiToHz(midi).toFixed(2)),
  vowels: VOWELS,
  formants: FORM,
};
fs.writeFileSync(path.join(OUT, 'truth.json'), JSON.stringify(truth, null, 2), 'utf8');

console.log('\n=== 生成校准对照 ===');
const controls = [];
const base = synthVowel({ f0: 220, durSec: 0.5, formants: FORM.a });
writeWav(path.join(OUT, 'controls', 'identity.wav'), base);
controls.push({ id: 'identity', file: 'controls/identity.wav', expect: { pitch: true, timbre: true, click: true } });

const correct = await vocodeShift(base, 261.63);
writeWav(path.join(OUT, 'controls', 'correct.wav'), correct);
controls.push({ id: 'correct', file: 'controls/correct.wav', targetHz: 261.63, expect: { pitch: true, timbre: true, click: true } });

const wrong = await vocodeShift(base, 261.63 * 2 ** (100 / 1200));
writeWav(path.join(OUT, 'controls', 'wrong-pitch.wav'), wrong);
controls.push({ id: 'wrong-pitch', file: 'controls/wrong-pitch.wav', targetHz: 261.63, expect: { pitch: false, timbre: true, click: true } });

const formant = synthVowel({ f0: 220, durSec: 0.5, formants: FORM.a, formantScale: 1.28 });
writeWav(path.join(OUT, 'controls', 'formant-shift.wav'), formant);
controls.push({ id: 'formant-shift', file: 'controls/formant-shift.wav', expect: { pitch: true, timbre: false, click: true } });

const clicky = Float32Array.from(correct);
const at = Math.round(0.25 * SR);
clicky[at] += 0.9;
writeWav(path.join(OUT, 'controls', 'click.wav'), clicky);
controls.push({
  id: 'click', file: 'controls/click.wav', targetHz: 261.63, clickSample: at,
  expect: { pitch: true, timbre: true, click: false }, controlDiff: +meanAbsDiff(clicky).toFixed(5),
});

fs.writeFileSync(path.join(OUT, 'controls.json'), JSON.stringify({ sampleRate: SR, controls }, null, 2), 'utf8');
controls.forEach((c) => console.log(`  ${c.id}: ${c.file}`));
console.log('\n完成：samples/test/{takes,controls,truth.json,controls.json}');
