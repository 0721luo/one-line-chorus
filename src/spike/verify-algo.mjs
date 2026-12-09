// 独立验证：用「换了音高 / 换了录音 / 换了时长」的留出条件复算，避免只看作者自己调过参的那组结果。
// 基线 = src/spike/separate.mjs（谐波梳状掩蔽）；新算法 = src/algo/separate-v2.mjs（Codex 写）。
// 评分：完整混音时间轴、零延拓、±50ms 内搜索最佳整数延迟（与作者口径一致，便于对照）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, resample, peak } from '../core/voice/dsp.js';
import { pitchTrack, medianFilter, f0At } from '../core/voice/pitch.js';
import { pitchMarks, psolaResynthesize } from '../core/voice/psola.js';
import { separateByTargets } from './separate.mjs';
import { separateVoices } from '../algo/separate-v2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SR = 22050;
const EXCERPT_SEC = 1.4;

const readWav = (file) => decodeWav(new Uint8Array(fs.readFileSync(file)));

function excerptFrom(file) {
  const wav = readWav(path.join(ROOT, 'samples', file));
  const mono = resample(wav.channels[0], wav.sampleRate, SR);
  const track = pitchTrack(mono, SR, { frame: 1024, hop: 256, band: [70, 4000] });
  const f0 = medianFilter(track.f0, 5);
  let first = 0;
  for (let i = 0; i < f0.length; i += 1) if (f0[i] > 0) { first = i; break; }
  const start = Math.max(0, first * track.hop - Math.round(0.08 * SR));
  return mono.slice(start, start + Math.round(EXCERPT_SEC * SR));
}

function makeVoices(excerpt, notes, durs) {
  const track = pitchTrack(excerpt, SR, { frame: 1024, hop: 256, band: [70, 4000] });
  track.f0 = medianFilter(track.f0, 5);
  const marks = pitchMarks(excerpt, SR, track);
  return notes.map((note, i) => {
    const { signal } = psolaResynthesize(excerpt, marks, SR, {
      outDurSec: durs[i],
      outF0: () => note,
      srcTime: (t) => t * ((excerpt.length / SR) / durs[i]),
      maxShiftSemitones: 18,
    });
    return signal;
  });
}

/** 保留原始语调起伏，只整体移调到目标音高附近 —— 更接近真人"说话"。 */
function makeVoicesContour(excerpt, notes, durs) {
  const track = pitchTrack(excerpt, SR, { frame: 1024, hop: 256, band: [70, 4000] });
  track.f0 = medianFilter(track.f0, 5);
  const marks = pitchMarks(excerpt, SR, track);
  const vals = [...track.f0].filter((v) => v > 0).sort((a, b) => a - b);
  const median = vals.length ? vals[Math.floor(vals.length / 2)] : 220;
  const srcDur = excerpt.length / SR;
  return notes.map((note, i) => {
    const scale = durs[i] / srcDur;
    const { signal } = psolaResynthesize(excerpt, marks, SR, {
      outDurSec: durs[i],
      outF0: (tOut) => {
        const f = f0At(track, tOut / scale);
        return f > 0 ? (note * f) / median : 0;
      },
      srcTime: (t) => t / scale,
      maxShiftSemitones: 18,
    });
    return signal;
  });
}

function mixVoices(voices, onsetsSec) {
  const end = Math.max(...voices.map((v, i) => onsetsSec[i] + v.length / SR));
  const len = Math.round((end + 0.25) * SR);
  const mix = new Float32Array(len);
  voices.forEach((v, i) => {
    const off = Math.round(onsetsSec[i] * SR);
    for (let j = 0; j < v.length && off + j < len; j += 1) mix[off + j] += v[j];
  });
  const p = peak(mix);
  if (p > 0.6) for (let i = 0; i < len; i += 1) mix[i] *= 0.6 / p;
  return mix;
}

const refFor = (voice, len, onsetSec) => {
  const ref = new Float32Array(len);
  const off = Math.round(onsetSec * SR);
  for (let j = 0; j < voice.length && off + j < len; j += 1) ref[off + j] = voice[j];
  return ref;
};

/** SI-SDR，允许 ±50ms 内的整体延迟（先粗后细）。 */
function bestSdr(est, ref) {
  const maxLag = Math.round(0.05 * SR);
  let best = [-Infinity, 0];
  const score = (lag) => {
    const n = Math.min(est.length, ref.length);
    let dot = 0, rr = 0;
    for (let i = 0; i < n; i += 1) {
      const j = i + lag;
      const e = j >= 0 && j < est.length ? est[j] : 0;
      dot += e * ref[i];
      rr += ref[i] * ref[i];
    }
    const a = rr > 1e-12 ? dot / rr : 0;
    let sig = 0, err = 0;
    for (let i = 0; i < n; i += 1) {
      const j = i + lag;
      const e = j >= 0 && j < est.length ? est[j] : 0;
      const s = a * ref[i];
      sig += s * s;
      const d = e - s;
      err += d * d;
    }
    return 10 * Math.log10(sig / Math.max(1e-12, err));
  };
  for (let lag = -maxLag; lag <= maxLag; lag += 22) {
    const v = score(lag);
    if (v > best[0]) best = [v, lag];
  }
  const center = best[1];
  for (let lag = center - 22; lag <= center + 22; lag += 1) {
    const v = score(lag);
    if (v > best[0]) best = [v, lag];
  }
  return best;
}

function runCase(label, sourceFile, notes, durs, onsets, { mode = 'flat', codexOpts = {} } = {}) {
  const excerpt = excerptFrom(sourceFile);
  const truths = mode === 'contour' ? makeVoicesContour(excerpt, notes, durs) : makeVoices(excerpt, notes, durs);
  const mix = mixVoices(truths, onsets);
  const refs = truths.map((v, i) => refFor(v, mix.length, onsets[i]));

  const t0 = Date.now();
  const baseline = separateByTargets(mix, SR, notes, { rangeSemitones: 2, harmonicWidth: 0.5, softFloor: 0.02 });
  const t1 = Date.now();
  const codex = separateVoices(mix, SR, notes, codexOpts);
  const t2 = Date.now();

  const rows = notes.map((note, i) => {
    const [bs] = bestSdr(baseline[i].signal, refs[i]);
    const [cs] = bestSdr(codex[i].signal, refs[i]);
    return { note, baseline: +bs.toFixed(1), codex: +cs.toFixed(1), gain: +(cs - bs).toFixed(1) };
  });
  const avg = (k) => +(rows.reduce((s, r) => s + r[k], 0) / rows.length).toFixed(1);
  return {
    label, sourceFile, notes, rows,
    baselineAvg: avg('baseline'), codexAvg: avg('codex'),
    msBaseline: t1 - t0, msCodex: t2 - t1, mixSeconds: +(mix.length / SR).toFixed(2),
  };
}

const cases = [
  runCase('留出音高（同录音）', '说话样本A.wav',
    [196.00, 246.94, 311.13, 415.30], [1.20, 1.45, 1.70, 1.95], [0, 0.018, -0.010, 0.030]),
  runCase('留出录音（同音高）', '说话样本B.wav',
    [164.81, 220.00, 293.66, 392.00], [1.15, 1.40, 1.65, 1.90], [0, 0.022, -0.014, 0.036]),
  runCase('留出两者 + 三人', '说话样本B.wav',
    [174.61, 233.08, 349.23], [1.25, 1.55, 1.75], [0, 0.020, -0.012]),
  runCase('自然语调（默认 ±20 音分）', '说话样本A.wav',
    [164.81, 220.00, 293.66, 392.00], [1.15, 1.40, 1.65, 1.90], [0, 0.022, -0.014, 0.036],
    { mode: 'contour' }),
  runCase('自然语调（放宽 ±200 音分）', '说话样本A.wav',
    [164.81, 220.00, 293.66, 392.00], [1.15, 1.40, 1.65, 1.90], [0, 0.022, -0.014, 0.036],
    { mode: 'contour', codexOpts: { rangeCents: 200 } }),
];

console.log('留出验证（每格：基线 dB → 新算法 dB）\n');
for (const c of cases) {
  console.log(`【${c.label}】源 ${c.sourceFile}，${c.notes.length} 人，混音 ${c.mixSeconds}s`);
  console.log('  音符(Hz)   基线   新算法   提升');
  c.rows.forEach((r) => console.log(`  ${String(r.note).padStart(8)}   ${String(r.baseline).padStart(5)}   ${String(r.codex).padStart(6)}   ${String(r.gain).padStart(5)}`));
  console.log(`  平均        ${String(c.baselineAvg).padStart(5)}   ${String(c.codexAvg).padStart(6)}   ${String((c.codexAvg - c.baselineAvg).toFixed(1)).padStart(5)}`);
  console.log(`  耗时       基线 ${c.msBaseline}ms，新算法 ${c.msCodex}ms\n`);
}

const out = path.join(ROOT, 'output', 'verify.json');
fs.writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), cases }, null, 2), 'utf8');
console.log(`已写出 ${path.relative(ROOT, out)}`);
