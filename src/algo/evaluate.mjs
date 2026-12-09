import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, fft, nextPow2, peak, resample } from '../core/voice/dsp.js';
import { f0Stats, medianFilter, pitchTrack } from '../core/voice/pitch.js';
import { pitchMarks, psolaResynthesize } from '../core/voice/psola.js';
import { separateByTargets, siSdr } from '../spike/separate.mjs';
import { separateVoices } from './separate-v2.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = path.join(root, 'output', 'algo');
const source = 'samples/说话样本A.wav';
const sampleRate = 22050;
const pitchOptions = { frame: 1024, hop: 256, band: [70, 4000] };
const targets = [164.81, 220, 293.66, 392];
const durations = [1.15, 1.40, 1.65, 1.90];
const onsetsMs = [0, 22, -14, 36];
const alignmentMs = 50;
const tailSeconds = 0.25;
const cases = [
  { targets: [targets[0], targets[3]], briefBaselineDb: -0.2 },
  { targets: targets.slice(0, 3), briefBaselineDb: null },
  { targets, briefBaselineDb: -4.9 },
];

function readExcerpt() {
  const wav = decodeWav(fs.readFileSync(path.join(root, source)));
  const mono = resample(wav.channels[0], wav.sampleRate, sampleRate);
  const probe = pitchTrack(mono, sampleRate, pitchOptions);
  const firstVoiced = medianFilter(probe.f0, 5).findIndex((hz) => hz > 0);
  if (firstVoiced < 0) throw new Error('No voiced frames in source');
  const start = Math.max(0, firstVoiced * probe.hop - Math.round(0.08 * sampleRate));
  const length = Math.round(1.4 * sampleRate);
  const signal = mono.slice(start, start + length);
  if (signal.length !== length) throw new Error('Source is too short for the 1.4 s excerpt');
  const track = pitchTrack(signal, sampleRate, pitchOptions);
  track.f0 = medianFilter(track.f0, 5);
  return { signal, start, marks: pitchMarks(signal, sampleRate, track) };
}

function makeMixture(notes, excerpt) {
  const rawOffsets = onsetsMs.slice(0, notes.length)
    .map((ms) => Math.round(ms * sampleRate / 1000));
  const origin = Math.min(...rawOffsets);
  const offsets = rawOffsets.map((offset) => offset - origin);
  const tracks = notes.map((target, i) => psolaResynthesize(excerpt.signal, excerpt.marks, sampleRate, {
    outDurSec: durations[i],
    outF0: () => target,
    srcTime: (time) => time * (excerpt.signal.length / sampleRate / durations[i]),
    maxShiftSemitones: 16,
  }).signal);
  const length = Math.max(...tracks.map((track, i) => track.length + offsets[i]))
    + Math.round(tailSeconds * sampleRate);
  const mix = new Float32Array(length);
  for (let i = 0; i < tracks.length; i++) {
    for (let j = 0; j < tracks[i].length; j++) mix[offsets[i] + j] += tracks[i][j];
  }
  const amplitude = peak(mix);
  if (!(amplitude > 0)) throw new Error('Silent mixture');
  const gain = 0.6 / amplitude;
  for (let i = 0; i < length; i++) mix[i] *= gain;
  const references = tracks.map((track, i) => {
    const reference = new Float32Array(length);
    reference.set(Float32Array.from(track, (value) => value * gain), offsets[i]);
    return reference;
  });
  return { mix, offsets, references };
}

// With zero extension both energies are constant, so the largest absolute
// cross-correlation maximizes SI-SDR. Check each integer lag via a linear FFT.
function alignedScore(estimate, reference) {
  const limit = Math.floor(alignmentMs * sampleRate / 1000);
  const size = nextPow2(estimate.length + reference.length - 1);
  const er = new Float64Array(size);
  const ei = new Float64Array(size);
  const rr = new Float64Array(size);
  const ri = new Float64Array(size);
  er.set(estimate);
  rr.set(reference);
  fft(er, ei);
  fft(rr, ri);
  for (let k = 0; k < size; k++) {
    const real = er[k] * rr[k] + ei[k] * ri[k];
    ei[k] = ei[k] * rr[k] - er[k] * ri[k];
    er[k] = real;
  }
  fft(er, ei, true);
  let lag = 0;
  for (let candidate = -limit; candidate <= limit; candidate++) {
    if (Math.abs(er[(candidate + size) % size]) > Math.abs(er[(lag + size) % size])) lag = candidate;
  }
  const alignedEstimate = new Float32Array(estimate.length + 2 * limit);
  const alignedReference = new Float32Array(alignedEstimate.length);
  alignedEstimate.set(estimate, limit - lag);
  alignedReference.set(reference, limit);
  return { sdrDb: siSdr(alignedEstimate, alignedReference), lagSamples: lag };
}

const round = (value) => Number(value.toFixed(3));
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

function writeWav(name, signal) {
  fs.writeFileSync(path.join(output, name), encodeWav([signal], sampleRate));
  return name;
}

function evaluate(testCase, excerpt) {
  const { targets: notes, briefBaselineDb } = testCase;
  const { mix, offsets, references } = makeMixture(notes, excerpt);
  const stems = separateVoices(mix, sampleRate, notes);
  const baseline = separateByTargets(mix, sampleRate, notes, {
    rangeSemitones: 2, harmonicWidth: 0.5, softFloor: 0.02,
  });
  const label = `${notes.length}p`;
  const mixFile = writeWav(`${label}-mix.wav`, mix);
  const rows = stems.map(({ target, signal }, i) => {
    const measured = alignedScore(signal, references[i]);
    const base = alignedScore(baseline[i].signal, references[i]);
    return {
      targetHz: target,
      durationSeconds: durations[i],
      onsetMs: onsetsMs[i],
      offsetSamples: offsets[i],
      sdrDb: measured.sdrDb,
      lagSamples: measured.lagSamples,
      medianPitchHz: round(f0Stats(pitchTrack(signal, sampleRate, pitchOptions).f0).median),
      baselineSdrDb: base.sdrDb,
      baselineLagSamples: base.lagSamples,
      deltaMeasuredBaselineDb: measured.sdrDb - base.sdrDb,
      referenceFile: writeWav(`${label}-ref-${i + 1}.wav`, references[i]),
      estimateFile: writeWav(`${label}-est-${i + 1}.wav`, signal),
    };
  });
  const averageSdrDb = mean(rows.map((row) => row.sdrDb));
  const measuredBaselineDb = mean(rows.map((row) => row.baselineSdrDb));
  return {
    speakers: notes.length,
    mixFile,
    mixPeak: peak(mix),
    averageSdrDb,
    measuredBaselineDb,
    deltaMeasuredBaselineDb: averageSdrDb - measuredBaselineDb,
    briefBaselineDb,
    deltaBriefBaselineDb: briefBaselineDb === null ? null : averageSdrDb - briefBaselineDb,
    rows,
  };
}

const excerpt = readExcerpt();
fs.mkdirSync(output, { recursive: true });
const results = cases.map((testCase) => evaluate(testCase, excerpt));
const report = {
  source,
  sampleRate,
  excerptStartSample: excerpt.start,
  excerptSamples: excerpt.signal.length,
  mixTailSeconds: tailSeconds,
  alignmentMs,
  scoring: 'Full mixture timeline, zero-extended, best integer lag within ±50 ms',
  cases: results,
};
fs.writeFileSync(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);

for (const result of results) {
  console.log(`\n${result.speakers} speakers`);
  console.table(result.rows.map((row) => ({
    'Target Hz': row.targetHz,
    'SI-SDR dB': round(row.sdrDb),
    'Baseline dB': round(row.baselineSdrDb),
    'Delta dB': round(row.deltaMeasuredBaselineDb),
    'Lag samples': row.lagSamples,
    'Median F0 Hz': row.medianPitchHz,
  })));
}
console.table(results.map((result) => ({
  Speakers: result.speakers,
  'Mean dB': round(result.averageSdrDb),
  'Measured baseline dB': round(result.measuredBaselineDb),
  'Measured delta dB': round(result.deltaMeasuredBaselineDb),
  'Brief baseline dB': result.briefBaselineDb,
  'Brief delta dB': result.deltaBriefBaselineDb === null ? null : round(result.deltaBriefBaselineDb),
})));
