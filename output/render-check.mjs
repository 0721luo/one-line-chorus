// 临时自检：三个假音节、90 BPM、两小节（8 拍）。
import assert from 'node:assert/strict';
import { renderSong } from '../src/core/render.mjs';
import { peak } from '../src/core/voice/dsp.js';

const sampleRate = 22050, bpm = 90, totalBeats = 8;
const beatSec = 60 / bpm;
const notes = [
  { midi: 69, startBeat: 0, durBeat: 1.8 },
  { midi: 72, startBeat: 1.8, durBeat: 2.1 },
  { midi: 76, startBeat: 3.9, durBeat: 1.5 },
];
const placement = notes.map((_, noteIndex) => ({
  noteIndex, takeId: `假歌手-${noteIndex + 1}`, unitIndex: noteIndex,
  shiftSemitones: 0, stretchRatio: 1,
}));
const stems = notes.map((note, noteIndex) => {
  const coreLength = Math.round(note.durBeat * beatSec * sampleRate);
  const pre = Math.round(0.01 * sampleRate), post = Math.round(0.02 * sampleRate);
  const samples = new Float32Array(pre + coreLength + post);
  for (let i = 0; i < samples.length; i++)
    samples[i] = 0.2 * Math.sin(2 * Math.PI * (220 + noteIndex * 55) * i / sampleRate);
  return { noteIndex, samples, durationSec: coreLength / sampleRate };
});
const song = { bpm, notes, totalBeats, sampleRate };
const { mix, score } = renderSong(placement, stems, song);
const expected = totalBeats * beatSec * sampleRate;
assert.ok(Math.abs(mix.length - expected) <= 1, `长度 ${mix.length}，预期 ${expected}`);
assert.ok(mix instanceof Float32Array);
assert.ok(mix.every(Number.isFinite), '混音含 NaN/Infinity');
assert.ok(peak(mix) <= 0.95, `峰值 ${peak(mix)} 超过 0.95`);
assert.equal(score.length, 3);
assert.ok(Array.isArray(score));
score.forEach((row, i) => {
  assert.deepEqual(Object.keys(row), ['noteIndex', 'takeId', 'startSec', 'durSec', 'gain']);
  assert.equal(row.noteIndex, i);
  assert.equal(row.takeId, placement[i].takeId);
  assert.equal(row.startSec, notes[i].startBeat * beatSec);
  assert.equal(row.durSec, notes[i].durBeat * beatSec);
  assert.equal(row.gain, 0.55);
});
console.log(`PASS render-check: 3 音节 / 8 拍；长度=${mix.length}（预期=${expected}，误差=${mix.length - expected}）；峰值=${peak(mix).toFixed(6)}；无 NaN/Infinity；score=3 项`);
