// 技术预演：同一句话，四个人同时说。
// 跑两条路线做对照：
//   路线 A「一人一麦」：每人一台设备各录一份（分离是天然的），验证"编排"这件事好不好听；
//   路线 B「单麦同录」：四个人围一个麦克风同时说，验证"靠音高分离"这件事能不能成立。
// 目的不是界面，而是先回答：这个点子卡在哪一步。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, resample, peak, rms } from '../core/voice/dsp.js';
import { pitchTrack, medianFilter, hzToMidi } from '../core/voice/pitch.js';
import { pitchMarks, psolaResynthesize } from '../core/voice/psola.js';
import { separateByTargets, siSdr } from './separate.mjs';
import { analyzeVoice, renderArrangement, marksFor } from './place.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SAMPLES = path.join(ROOT, 'samples');
const OUT = path.join(ROOT, 'output');
fs.mkdirSync(OUT, { recursive: true });

const SR = 22050;
const EXCERPT_SEC = 1.4;
const NAMES = ['一号', '二号', '三号', '四号'];
// 四个人各分一个音（主音铺底是 A，这四个音都在 A 小调附近）
const NOTES = [164.81, 220.00, 293.66, 392.00]; // E3 A3 D4 G4：四度叠置，谐波重叠最严重
const NOTES_WIDE = [130.81, 207.65, 329.63, 523.25]; // C3 G#3 E4 C5：拉宽、避开四/五度
const SPEEDS = [1.15, 1.40, 1.65, 1.90]; // 模拟四个人语速不同
const ONSETS = [0.000, 0.022, -0.014, 0.036]; // 模拟人类起音不同步
const BPM = 90;
const SLOTS = [0, 2, 4, 6];

const readWav = (file) => decodeWav(new Uint8Array(fs.readFileSync(file)));
const writeWav = (name, channels, rate = SR) => {
  const file = path.join(OUT, name);
  fs.writeFileSync(file, encodeWav(channels, rate));
  return file;
};
const db = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
const medianOf = (arr) => {
  const vals = [...arr].filter((v) => v > 0).sort((a, b) => a - b);
  return vals.length ? vals[Math.floor(vals.length / 2)] : 0;
};

console.log('=== 1. 取一段真实说话声，当作"那一句话" ===');
const wavA = readWav(path.join(SAMPLES, '说话样本A.wav'));
const mono = resample(wavA.channels[0], wavA.sampleRate, SR);
const probe = pitchTrack(mono, SR, { frame: 1024, hop: 256, band: [70, 4000] });
const probeF0 = medianFilter(probe.f0, 5);
let firstVoiced = 0;
for (let i = 0; i < probeF0.length; i += 1) if (probeF0[i] > 0) { firstVoiced = i; break; }
const startSample = Math.max(0, firstVoiced * probe.hop - Math.round(0.08 * SR));
const excerpt = mono.slice(startSample, startSample + Math.round(EXCERPT_SEC * SR));
const excerptTrack = pitchTrack(excerpt, SR, { frame: 1024, hop: 256, band: [70, 4000] });
excerptTrack.f0 = medianFilter(excerptTrack.f0, 5);
const excerptMarks = pitchMarks(excerpt, SR, excerptTrack);
const excerptDur = excerpt.length / SR;
console.log(`  片段 ${excerptDur.toFixed(2)} 秒，中位音高 ${medianOf(excerptTrack.f0).toFixed(0)} Hz`);

/** 造四个"人"：同一句话、各自一个音、语速不同 */
function makeVoices(notes) {
  return notes.map((note, i) => {
    const dur = SPEEDS[i];
    const { signal, warnings } = psolaResynthesize(excerpt, excerptMarks, SR, {
      outDurSec: dur,
      outF0: () => note,
      srcTime: (tOut) => tOut * (excerptDur / dur),
      maxShiftSemitones: 16,
    });
    return { name: NAMES[i], note, dur, signal, warnings };
  });
}

function mixVoices(voices, tailSec = 0.25) {
  const longest = Math.max(...voices.map((v, i) => ONSETS[i] + v.signal.length / SR));
  const len = Math.round((longest + tailSec) * SR);
  const mix = new Float32Array(len);
  voices.forEach((v, i) => {
    const off = Math.round(ONSETS[i] * SR);
    for (let j = 0; j < v.signal.length && off + j < len; j += 1) mix[off + j] += v.signal[j];
  });
  const p = peak(mix);
  if (p > 0.6) for (let i = 0; i < len; i += 1) mix[i] *= 0.6 / p;
  return mix;
}

/** 把每条人声按语速排名塞进时间槽，行由音高决定 */
function arrange(stems, label) {
  const analyzed = stems.map((s) => {
    const info = analyzeVoice(s.signal, SR);
    return { ...s, info };
  });
  const order = [...analyzed].sort((a, b) => b.info.rate - a.info.rate); // 说得越快越靠前
  const voices = order.map((item, rank) => ({
    signal: item.signal,
    marks: marksFor(item.signal, SR),
    noteHz: item.note ?? item.target,
    slotBeat: SLOTS[rank % SLOTS.length],
    durSec: 2 * (60 / BPM),
  }));
  const { mix, score, loopSec } = renderArrangement(voices, SR, { bpm: BPM, bars: 2 });
  const file = writeWav(`03-成品-${label}.wav`, [mix]);
  return {
    label,
    loopSec,
    peak: +peak(mix).toFixed(3),
    file: path.basename(file),
    placement: order.map((item, rank) => ({
      name: item.name,
      noteHz: +((item.note ?? item.target) || 0).toFixed(2),
      rate: +item.info.rate.toFixed(2),
      syllables: item.info.syllables,
      slotBeat: SLOTS[rank % SLOTS.length],
      slotSec: +(SLOTS[rank % SLOTS.length] * (60 / BPM)).toFixed(2),
    })),
    score,
  };
}

/** 单麦同录：混音后按目标音高拆开，并给出与真值的 SI-SDR */
function separateAndScore(notes, label) {
  const voices = makeVoices(notes);
  const mix = mixVoices(voices);
  writeWav(`01-同录-${label}.wav`, [mix]);
  const stems = separateByTargets(mix, SR, notes, { rangeSemitones: 2, harmonicWidth: 0.5, softFloor: 0.02 });
  const rows = stems.map((stem, i) => {
    const off = Math.round(ONSETS[i] * SR);
    const ref = new Float32Array(mix.length);
    for (let j = 0; j < voices[i].signal.length && off + j < mix.length; j += 1) ref[off + j] = voices[i].signal[j];
    const from = Math.max(0, off - Math.round(0.06 * SR));
    const to = Math.min(mix.length, off + voices[i].signal.length + Math.round(0.06 * SR));
    const sdr = siSdr(stem.signal.slice(from, to), ref.slice(from, to));
    const estPitch = medianOf(pitchTrack(stem.signal, SR, { frame: 1024, hop: 256, band: [70, 4000] }).f0);
    return {
      name: NAMES[i],
      targetHz: notes[i],
      sdrDb: +sdr.toFixed(1),
      estPitchHz: +estPitch.toFixed(1),
      refRmsDb: +db(rms(ref.slice(from, to))).toFixed(1),
      estRmsDb: +db(rms(stem.signal.slice(from, to))).toFixed(1),
    };
  });
  stems.forEach((stem, i) => writeWav(`02-分离-${label}-${NAMES[i]}.wav`, [stem.signal]));
  const named = stems.map((stem, i) => ({ ...stem, name: NAMES[i] }));
  return { voices, mix, stems: named, rows, avgSdr: rows.reduce((s, r) => s + r.sdrDb, 0) / rows.length };
}

console.log('\n=== 2. 路线 A：一人一麦（分离是天然的） ===');
const ideal = makeVoices(NOTES);
ideal.forEach((v, i) => {
  console.log(`  ${v.name}：目标 ${v.note.toFixed(1)} Hz，时长 ${v.dur.toFixed(2)}s，相对 220Hz 变调 ${(12 * Math.log2(v.note / 220)).toFixed(1)} 半音${v.warnings.length ? '（有警告）' : ''}`);
});
const arrangementIdeal = arrange(ideal, '一人一麦');
console.log(`  成品 ${arrangementIdeal.file}，循环 ${arrangementIdeal.loopSec}s，峰值 ${arrangementIdeal.peak}`);
arrangementIdeal.placement.forEach((p) => {
  console.log(`    ${p.name}：语速 ${p.rate} 音节/秒 → 第 ${p.slotBeat} 拍（${p.slotSec}s），音高 ${p.noteHz} Hz`);
});

console.log('\n=== 3. 路线 B：单麦同录 + 按音高分离（四度叠置，最坏情况） ===');
const sepQuartal = separateAndScore(NOTES, '四度叠置');
console.log('  人    目标音(Hz)  SI-SDR(dB)  分离后中位音高(Hz)');
sepQuartal.rows.forEach((r) => console.log(`  ${r.name}    ${String(r.targetHz).padStart(7)}   ${String(r.sdrDb).padStart(8)}   ${String(r.estPitchHz).padStart(14)}`));
console.log(`  平均 SI-SDR ${sepQuartal.avgSdr.toFixed(1)} dB`);
const arrangementSep = arrange(sepQuartal.stems, '单麦分离');
console.log(`  用分离结果编排的成品 ${arrangementSep.file}，循环 ${arrangementSep.loopSec}s`);

console.log('\n=== 4. 路线 B2：单麦同录，把四个音拉宽（最好情况） ===');
const sepWide = separateAndScore(NOTES_WIDE, '宽音程');
console.log('  人    目标音(Hz)  SI-SDR(dB)  分离后中位音高(Hz)');
sepWide.rows.forEach((r) => console.log(`  ${r.name}    ${String(r.targetHz).padStart(7)}   ${String(r.sdrDb).padStart(8)}   ${String(r.estPitchHz).padStart(14)}`));
console.log(`  平均 SI-SDR ${sepWide.avgSdr.toFixed(1)} dB`);

console.log('\n=== 5. 两个人呢？（同样单麦同录） ===');
const pairFar = separateAndScore([164.81, 392.00], '双人-远');   // 约 15 个半音
const pairNear = separateAndScore([164.81, 220.00], '双人-近');  // 纯四度，谐波大量重合
for (const [label, res] of [['远音程（E3+G4）', pairFar], ['近音程（E3+A3）', pairNear]]) {
  console.log(`  ${label}：平均 SI-SDR ${res.avgSdr.toFixed(1)} dB；分离后中位音高 ${res.rows.map((r) => r.estPitchHz.toFixed(0)).join(' / ')} Hz`);
}

const report = {
  generatedAt: new Date().toISOString(),
  source: 'samples/说话样本A.wav（取 1.4 秒，中位音高 ' + medianOf(excerptTrack.f0).toFixed(0) + ' Hz）',
  excerptSec: +excerptDur.toFixed(2),
  idealRoute: { notes: NOTES, arrangement: arrangementIdeal },
  sameMixRoute: {
    quartal: { notes: NOTES, rows: sepQuartal.rows, avgSdr: +sepQuartal.avgSdr.toFixed(1), arrangement: arrangementSep },
    wide: { notes: NOTES_WIDE, rows: sepWide.rows, avgSdr: +sepWide.avgSdr.toFixed(1) },
    pairs: {
      far: { notes: [164.81, 392.0], rows: pairFar.rows, avgSdr: +pairFar.avgSdr.toFixed(1) },
      near: { notes: [164.81, 220.0], rows: pairNear.rows, avgSdr: +pairNear.avgSdr.toFixed(1) },
    },
  },
};
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
console.log('\n完成：output/ 下有 WAV 与 report.json。');
