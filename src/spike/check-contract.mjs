// 职责：v2 手工金标准与拒绝路径自检；直接执行才运行，import 时不产生副作用。
// 手算：目标 MIDI=[69,70,71]，每音 0.5s；A=[69,69,71]，B=[70,70,70]。
// 单项基价 A=[0,3,0]，B=[3,0,3]；期望次数=1.5，使用前计数。
// ABA=0；AAA=5.6，AAB=6.8，ABB=3.8，BAA=6.8，BAB=9，BBA=3.8，BBB=8.6。
// 最优 ABA，逐步 cost=[0,0,0]。去掉零移调：A=[68,68,70]，B=[71,71,72]。
// 此时 A=[3,6,3]、B=[6,3,3]，ABA=9，ABB=9.8，其余更大。
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { CONTRACT_VERSION, segmentTake, unitFeatures } from '../core/analyze.mjs';
import { matchUnits } from '../core/match.mjs';
import { renderSyllable, tuneStem } from '../core/tune.mjs';
import { psola2 } from '../core/voice/psola2.mjs';
import { midiToHz } from '../core/voice/pitch.js';

/** 生成确定性契约单元，匹配用精确音高避免检测误差污染手算。 */
function fixture(a, b) {
  return Object.fromEntries([['A', a], ['B', b]].map(([id, pitches]) => [id, pitches.map((m, i) => ({
    takeId: id, index: i, startSample: i * 11025, endSample: (i + 1) * 11025, sampleRate: 22050,
    f0Median: midiToHz(m), f0Frames: new Float32Array(8).fill(midiToHz(m)), voicedMask: new Uint8Array(8).fill(1),
    rmsDb: -18, formantsHz: null, ltas: new Float32Array(513),
  }))]));
}

/** 运行所有断言；可导入调用，模块加载不自动计算。 */
export function checkContract() {
  const melody = { contractVersion: CONTRACT_VERSION, bpm: 120, notes: [69, 70, 71].map((midi, i) => ({ midi, startBeat: i, durBeat: 1 })) };
  const inputs = fixture([69, 69, 71], [70, 70, 70]);
  const out = matchUnits(inputs, melody);
  assert.equal(out.ok, true); assert.equal(out.contractVersion, 'v2');
  assert.deepEqual(out.assignments.map(a => a.takeId), ['A', 'B', 'A']);
  assert.ok(Math.abs(out.totalCost) < 1e-8);
  for (const a of out.assignments) {
    assert.equal(a.feasible, true); assert.equal(a.stretchRatio, 1);
    assert.ok(Math.abs(a.shiftSemitones) < 1e-8); assert.ok(Math.abs(a.cost) < 1e-8);
  }
  // 独立穷举八条路径复核手算，包括选择前计数的包场代价。
  const expected = [5.6, 6.8, 0, 3.8, 6.8, 9, 3.8, 8.6];
  for (let bits = 0; bits < 8; bits++) {
    const counts = [0, 0]; let total = 0, prev = -1;
    for (let k = 0; k < 3; k++) {
      const s = (bits >> (2 - k)) & 1;
      total += [[0, 3, 0], [3, 0, 3]][s][k] + (s === prev ? 0.8 : 0) + 2 * Math.max(0, counts[s] - 1.5);
      counts[s]++; prev = s;
    }
    assert.ok(Math.abs(total - expected[bits]) < 1e-8);
  }
  const shifted = matchUnits(fixture([68, 68, 70], [71, 71, 72]), melody);
  assert.equal(shifted.ok, true); assert.deepEqual(shifted.assignments.map(a => a.takeId), ['A', 'B', 'A']);
  assert.ok(Math.abs(shifted.totalCost - 9) < 1e-5);
  assert.equal(matchUnits(inputs, melody, { timeoutMs: 0 }).code, 'NO_FEASIBLE_MATCH');
  assert.match(matchUnits(inputs, melody, { timeoutMs: 0 }).message, /超时/);
  assert.match(matchUnits(inputs, melody, { maxNodes: 0 }).message, /上限/);
  assert.equal(matchUnits(inputs, { ...melody, notes: [{ midi: 110, startBeat: 0, durBeat: 1 }] }).code, 'PITCH_TRACK_FAILED');
  const unusable = fixture([69, 69, 71], [70, 70, 70]);
  for (const units of Object.values(unusable)) units[1].voicedMask.fill(0);
  assert.equal(matchUnits(unusable, melody).code, 'NO_FEASIBLE_MATCH');
  const coverage = fixture([69, 69, 71], [69, 70, 71]);
  coverage.C = coverage.B.map(u => ({ ...u, takeId: 'C', voicedMask: u.voicedMask.slice() }));
  for (const id of ['B', 'C']) for (let k = 1; k < 3; k++) coverage[id][k].voicedMask.fill(0);
  assert.match(matchUnits(coverage, melody).message, /覆盖/);
  const sr = 22050, samples = Float32Array.from({ length: 11025 }, (_, i) => 0.2 * Math.sin(2 * Math.PI * 220 * i / sr));
  const segmented = segmentTake(samples, sr, { takeId: 'test', expectedCount: 1, boundaries: [0, 0.5] });
  assert.equal(segmented.ok, true); const unit = segmented.units[0];
  assert.ok(Math.abs(unit.f0Median - 220) < 2); assert.equal(unit.f0Frames.length, unit.voicedMask.length);
  assert.equal(unit.transientMask.length, unit.voicedMask.length);
  assert.equal(unit.startSample, 0); assert.equal(unit.endSample, 11025);
  assert.equal(segmentTake(samples, sr, { expectedCount: 2, boundaries: [0, 0.5] }).code, 'SEGMENT_LOW_CONFIDENCE');
  const silence = unitFeatures({ samples: new Float32Array(4096) }, sr);
  assert.equal(silence.f0Median, 0); assert.ok(silence.voicedMask.every(v => v === 0));
  assert.equal(psola2(unit, 500, 0.5, sr).code, 'SHIFT_TOO_LARGE');
  for (const [hz, dur] of [[220, 0.5], [330, 0.7], [165, 0.3]]) {
    const rendered = renderSyllable(unit, hz, dur, sr);
    assert.equal(rendered.ok, true, JSON.stringify(rendered.ok ? {} : rendered));
    assert.equal(rendered.coreSamples.length, Math.round(dur * sr));
    assert.equal(rendered.coreStartSample, Math.round(0.01 * sr));
    assert.ok(Math.abs(rendered.pitchErrorCents) <= 25); assert.ok(rendered.signal.every(Number.isFinite));
    assert.ok(Math.abs(20 * Math.log10(Math.sqrt(rendered.coreSamples.reduce((s, v) => s + v * v, 0) / rendered.coreSamples.length)) + 18) < 0.01);
  }
  const clean = psola2({ ...unit, voicedMask: new Uint8Array(unit.voicedMask.length) }, 330, 0.7, sr);
  assert.equal(clean.ok, true); assert.ok(clean.signal.subarray(1024, -1024).some(v => Math.abs(v) > 0.01));
  const mix = tuneStem(samples, sr);
  assert.equal(mix.ok, true); assert.ok(mix.signal.every(v => Number.isFinite(v) && Math.abs(v) <= 0.950001));
  return 'PASS contract v2: manual ABA cost=0; nonzero-shift ABA cost=9; filters/coverage/limits/analysis/PSOLA/WSOLA/tuning';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(checkContract()); }
  catch (err) { console.error('FAIL contract v2:', err.message); process.exitCode = 1; }
}
