// 对照验证：自然语调下，三种分离器的表现。
//   基线 = spike/separate.mjs（硬掩蔽）
//   第二版 = algo/separate-v2.mjs（Codex，固定目标音）
//   曲线版 = algo/separate-contour.mjs（逐帧跟踪，保留语调起伏）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, resample, peak } from '../core/voice/dsp.js';
import { pitchTrack, medianFilter, f0At } from '../core/voice/pitch.js';
import { pitchMarks, psolaResynthesize } from '../core/voice/psola.js';
import { separateByTargets } from './separate.mjs';
import { separateVoices } from '../algo/separate-v2.mjs';
import { separateWithContours } from '../algo/separate-contour.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SR = 22050;
const EXCERPT_SEC = 1.4;

const readWav = (file) => decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, 'samples', file))));

function excerptFrom(file) {
  const wav = readWav(file);
  const mono = resample(wav.channels[0], wav.sampleRate, SR);
  const track = pitchTrack(mono, SR, { frame: 1024, hop: 256, band: [70, 4000] });
  const f0 = medianFilter(track.f0, 5);
  let first = 0;
  for (let i = 0; i < f0.length; i += 1) if (f0[i] > 0) { first = i; break; }
  const start = Math.max(0, first * track.hop - Math.round(0.08 * SR));
  return mono.slice(start, start + Math.round(EXCERPT_SEC * SR));
}

/** 保留原始语调：整体移到目标音高附近，起伏不变。 */
function voicesContour(excerpt, notes, durs, compress = 1) {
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
        if (!(f > 0)) return 0;
        const semis = 12 * Math.log2(f / median) * compress; // 以半音为单位收窄/保持
        return note * Math.pow(2, semis / 12);
      },
      srcTime: (t) => t / scale,
      maxShiftSemitones: 18,
    });
    return signal;
  });
}

/** 拉平：所有人锁在固定音上（对照用）。 */
function voicesFlat(excerpt, notes, durs) {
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

function mixVoices(voices, onsets) {
  const end = Math.max(...voices.map((v, i) => onsets[i] + v.length / SR));
  const len = Math.round((end + 0.25) * SR);
  const mix = new Float32Array(len);
  voices.forEach((v, i) => {
    const off = Math.round(onsets[i] * SR);
    for (let j = 0; j < v.length && off + j < len; j += 1) mix[off + j] += v[j];
  });
  const p = peak(mix);
  if (p > 0.6) for (let i = 0; i < len; i += 1) mix[i] *= 0.6 / p;
  return mix;
}

function bestSdr(est, ref) {
  const maxLag = Math.round(0.05 * SR);
  const score = (lag) => {
    const n = Math.min(est.length, ref.length);
    let dot = 0; let rr = 0;
    for (let i = 0; i < n; i += 1) {
      const j = i + lag;
      const e = j >= 0 && j < est.length ? est[j] : 0;
      dot += e * ref[i]; rr += ref[i] * ref[i];
    }
    const a = rr > 1e-12 ? dot / rr : 0;
    let sig = 0; let err = 0;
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
  let best = [-Infinity, 0];
  for (let lag = -maxLag; lag <= maxLag; lag += 22) {
    const v = score(lag);
    if (v > best[0]) best = [v, lag];
  }
  const c = best[1];
  for (let lag = c - 22; lag <= c + 22; lag += 1) {
    const v = score(lag);
    if (v > best[0]) best = [v, lag];
  }
  return best[0];
}

function run(label, source, notes, durs, onsets, mode, contourOpts = {}, compress = 1) {
  const excerpt = excerptFrom(source);
  const truths = mode === 'flat'
    ? voicesFlat(excerpt, notes, durs)
    : voicesContour(excerpt, notes, durs, compress);
  const mix = mixVoices(truths, onsets);
  const refs = truths.map((truth, i) => {
    const ref = new Float32Array(mix.length);
    const off = Math.round(onsets[i] * SR);
    for (let j = 0; j < truth.length && off + j < mix.length; j += 1) ref[off + j] = truth[j];
    return ref;
  });
  const t0 = Date.now();
  const base = separateByTargets(mix, SR, notes, { rangeSemitones: 2, harmonicWidth: 0.5, softFloor: 0.02 });
  const t1 = Date.now();
  const v2 = separateVoices(mix, SR, notes);
  const t2 = Date.now();
  const v2w = separateVoices(mix, SR, notes, { rangeCents: 200 });
  const tw = Date.now();
  const cv = separateWithContours(mix, SR, notes, contourOpts);
  const t3 = Date.now();
  const hybrid = separateVoices(mix, SR, notes, { preservePitch: true, bandSemitones: 3 });
  const t4 = Date.now();
  const rows = notes.map((note, i) => ({
    note,
    base: +bestSdr(base[i].signal, refs[i]).toFixed(1),
    v2: +bestSdr(v2[i].signal, refs[i]).toFixed(1),
    v2w: +bestSdr(v2w[i].signal, refs[i]).toFixed(1),
    contour: +bestSdr(cv[i].signal, refs[i]).toFixed(1),
    hybrid: +bestSdr(hybrid[i].signal, refs[i]).toFixed(1),
  }));
  const avg = (k) => +(rows.reduce((s, r) => s + r[k], 0) / rows.length).toFixed(1);
  console.log(`\n【${label}】${mode === 'flat' ? '音高拉平' : '保留语调'}，${notes.length} 人，混音 ${(mix.length / SR).toFixed(2)}s`);
  console.log('   音符(Hz)   硬掩蔽   固定目标  固定目标宽   跟踪掩蔽   跟踪+拟合');
  rows.forEach((r) => console.log(`  ${String(r.note).padStart(8)}   ${String(r.base).padStart(6)}   ${String(r.v2).padStart(8)}   ${String(r.v2w).padStart(9)}   ${String(r.contour).padStart(8)}   ${String(r.hybrid).padStart(8)}`));
  console.log(`  平均         ${String(avg('base')).padStart(6)}   ${String(avg('v2')).padStart(8)}   ${String(avg('v2w')).padStart(9)}   ${String(avg('contour')).padStart(8)}   ${String(avg('hybrid')).padStart(8)}`);
  console.log(`  耗时(ms)      ${t1 - t0} / ${t2 - t1} / ${tw - t2} / ${t3 - tw} / ${t4 - t3}`);
  return { label, mode, compress, notes, rows, avg: { base: avg('base'), v2: avg('v2'), v2w: avg('v2w'), contour: avg('contour'), hybrid: avg('hybrid') } };
}

const results = [
  run('自然语调 A（调参音高）', '说话样本A.wav', [164.81, 220.00, 293.66, 392.00], [1.15, 1.40, 1.65, 1.90], [0, 0.022, -0.014, 0.036], 'contour'),
  run('自然语调 B（留出音高）', '说话样本A.wav', [196.00, 246.94, 311.13, 415.30], [1.20, 1.45, 1.70, 1.95], [0, 0.018, -0.010, 0.030], 'contour'),
  run('自然语调 C（留出录音）', '说话样本B.wav', [164.81, 220.00, 293.66, 392.00], [1.15, 1.40, 1.65, 1.90], [0, 0.022, -0.014, 0.036], 'contour'),
  run('自然语调 D（宽带 3.5 半音）', '说话样本A.wav', [164.81, 220.00, 293.66, 392.00], [1.15, 1.40, 1.65, 1.90], [0, 0.022, -0.014, 0.036], 'contour', { bandSemitones: 3.5 }),
  run('音高拉平（对照）', '说话样本A.wav', [164.81, 220.00, 293.66, 392.00], [1.15, 1.40, 1.65, 1.90], [0, 0.022, -0.014, 0.036], 'flat'),
  run('半拉平：语调幅度收到一半', '说话样本A.wav', [164.81, 220.00, 293.66, 392.00], [1.15, 1.40, 1.65, 1.90], [0, 0.022, -0.014, 0.036], 'contour', {}, 0.5),
  run('半拉平：收到三成', '说话样本A.wav', [164.81, 220.00, 293.66, 392.00], [1.15, 1.40, 1.65, 1.90], [0, 0.022, -0.014, 0.036], 'contour', {}, 0.3),
];

fs.writeFileSync(path.join(ROOT, 'output', 'verify-contour.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2), 'utf8');
console.log('\n已写出 output/verify-contour.json');
