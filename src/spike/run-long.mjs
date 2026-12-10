// 职责：长片段合成——以《两只老虎》为旋律模板，从长音源里取足够多的音节，生成约半分钟的成品。
// 与 run-testset 的区别：旋律是**外生**的固定曲调（不是由源音高量化得到），音数 32。
// 用法：node src/spike/run-long.mjs [源文件] [输出标签]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, peak } from '../core/voice/dsp.js';
import { unitFeatures } from '../core/analyze.mjs';
import { matchUnits } from '../core/match.mjs';
import { renderSyllable, tuneStem } from '../core/tune.mjs';
import { renderSong } from '../core/render.mjs';
import { denoise } from '../core/voice/denoise.mjs';
import { separate } from '../core/voice/separate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'output', 'long');
fs.mkdirSync(OUT, { recursive: true });

const SR = 22050;
const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

// 《两只老虎》（C 大调，C4=60）：1 2 3 1 | 1 2 3 1 | 3 4 5 - | 3 4 5 - | 5 6 5 4 3 1 | 5 6 5 4 3 1 | 2 5̲ 1 - | 2 5̲ 1 -
// 每个音符 [相对 C4 的半音数, 拍数]；5̲ = 低八度的 sol。
const DEGREES = [
  [0, 1], [2, 1], [4, 1], [0, 1],   [0, 1], [2, 1], [4, 1], [0, 1],
  [4, 1], [5, 1], [7, 2],           [4, 1], [5, 1], [7, 2],
  [7, 1], [9, 1], [7, 1], [5, 1], [4, 1], [0, 1],   [7, 1], [9, 1], [7, 1], [5, 1], [4, 1], [0, 1],
  [2, 1], [-5, 1], [0, 2],          [2, 1], [-5, 1], [0, 2],
];
const TOTAL_BEATS = DEGREES.reduce((s, d) => s + d[1], 0);

const srcArg = process.argv[2] || 'samples/web/BV1tsCFzMEqc-22k.wav';
const tag = process.argv[3] || 'tigers';
const srcPath = path.join(ROOT, srcArg);
const wav = decodeWav(new Uint8Array(fs.readFileSync(srcPath)));
const raw = wav.channels[0];

console.log(`=== 长片段：两只老虎 ===`);
console.log(`  源：${srcArg}（${(raw.length / SR).toFixed(1)}s）`);

// 1) 降噪 + 分离（自动档，证据不足则直通）
const d = denoise(raw, SR, { mode: 'full' });
if (d.ok === false) { console.error('降噪失败：', d.message); process.exit(1); }
const sp = separate(d.signal, SR, { mode: 'auto' });
if (sp.ok === false) { console.error('分离失败：', sp.message); process.exit(1); }
const src = sp.signal, analysis = sp.analysis ?? d.signal;
console.log(`  降噪 nsr ${d.stats.globalNsrDb.toFixed(1)}dB bypass ${d.stats.bypass.toFixed(2)}；分离强度 ${sp.stats.strength.toFixed(2)}`);

// 2) 用语音存在概率定位活跃段，段内切音节（目标时长 0.45~0.60s）
const hopSec = d.stats.presenceHopSec, pres = d.presence;
const regions = [];
{
  let start = -1;
  for (let i = 0; i < pres.length; i += 1) {
    if (pres[i] > 0.5) { if (start < 0) start = i; }
    else if (start >= 0) { if ((i - start) * hopSec >= 0.5) regions.push([start * hopSec, i * hopSec]); start = -1; }
  }
  if (start >= 0 && (pres.length - start) * hopSec >= 0.5) regions.push([start * hopSec, pres.length * hopSec]);
}
console.log(`  语音活跃段 ${regions.length} 个`);

// 两档音节时长：短音（1 拍）用 0.5s，长音（2 拍）需要更长的源音节，否则伸缩比会超过上限 2。
const SYL_SECS = [0.5, 0.85];
const cands = [];
for (const SYL_SEC of SYL_SECS) {
  for (const [a, b] of regions) {
    const dur = b - a;
    const n = Math.max(1, Math.round(dur / SYL_SEC));
    for (let i = 0; i < n; i += 1) {
      const s = a + (dur * i) / n, e = a + (dur * (i + 1)) / n;
      const sa = Math.round(s * SR), sb = Math.round(e * SR);
      if (sb - sa < 0.3 * SR || sb > src.length) continue;
      const x = src.slice(sa, sb);
      const u = unitFeatures({ samples: x }, SR);
      if (u.ok === false) continue;
      const vr = u.voicedMask.reduce((p, c) => p + c, 0) / Math.max(1, u.voicedMask.length);
      if (vr < 0.45 || !(u.f0Median >= 80 && u.f0Median <= 450)) continue;
      // 逐帧稳定性：偏离中位超过 3 半音的浊音帧比例
      let unstable = 0, voiced = 0;
      for (let j = 0; j < u.f0Frames.length; j += 1) {
        if (u.voicedMask[j] !== 1 || !(u.f0Frames[j] > 0)) continue;
        voiced += 1;
        if (Math.abs(12 * Math.log2(u.f0Frames[j] / u.f0Median)) > 3) unstable += 1;
      }
      cands.push({ ...u, takeId: tag, index: -1, startSample: sa, endSample: sb, samples: x, analysisSamples: analysis.slice(sa, sb), vr, unstable: voiced ? unstable / voiced : 1, srcStartSec: s, sylSec: SYL_SEC });
    }
  }
}
console.log(`  候选音节 ${cands.length} 个（需 ${DEGREES.length} 个）`);
const need = DEGREES.length;
if (cands.length < need) { console.error(`候选音节不足：${cands.length} < ${need}`); process.exit(1); }

// 3) BPM 先定（音节时长是否够用取决于它）
const targetTotalSec = 30;
const bpm = Math.round((TOTAL_BEATS * 60) / targetTotalSec);
const beatSec = 60 / bpm;
console.log(`  ${TOTAL_BEATS} 拍 @ ${bpm} BPM → 每拍 ${beatSec.toFixed(3)}s，总长 ${(TOTAL_BEATS * beatSec).toFixed(1)}s`);

// 4) 按旋律选音节：不是"先挑最稳的再配旋律"，而是**每个音去挑 f0 与时长都合适的音节**。
//    约束：|移调| ≤ 9 半音，且伸缩比 ∈ [0.55, 1.9]（合成器上限是 [0.5, 2]，留余量）。
const f0s = cands.map((u) => u.f0Median).sort((a, b) => a - b);
const medF0 = f0s[f0s.length >> 1];
const medMidi = 69 + 12 * Math.log2(medF0 / 440);
const MAX_SHIFT = 9, STRETCH_MIN = 0.55, STRETCH_MAX = 1.9;
const score = (u) => u.vr - u.unstable; // 浊音占比高、逐帧不稳定比例低者优
const noteDur = (beats) => beats * 0.92 * beatSec;
const feasible = (u, hz, beats) => {
  if (Math.abs(12 * Math.log2(hz / u.f0Median)) > MAX_SHIFT) return false;
  const st = noteDur(beats) / ((u.endSample - u.startSample) / SR);
  return st >= STRETCH_MIN && st <= STRETCH_MAX;
};

let bestBase = null, bestCover = -1, bestCost = Infinity;
for (let base = Math.round(medMidi) - 12; base <= Math.round(medMidi) + 12; base += 1) {
  let cover = 0, cost = 0;
  for (const [semi, beats] of DEGREES) {
    const hz = midiToHz(base + semi);
    let best = Infinity;
    for (const u of cands) {
      if (!feasible(u, hz, beats)) continue;
      const s = Math.abs(12 * Math.log2(hz / u.f0Median));
      if (s < best) best = s;
    }
    if (best < Infinity) { cover += 1; cost += best; }
  }
  if (cover > bestCover || (cover === bestCover && cost < bestCost)) { bestCover = cover; bestCost = cost; bestBase = base; }
}
if (bestCover < need) { console.error(`没有任何主音位置能让 ${need} 个音都找到可行音节（最好只覆盖 ${bestCover}）`); process.exit(1); }
const baseMidi = bestBase;
console.log(`  源中位 f0 ${medF0.toFixed(0)}Hz（${medMidi.toFixed(1)} MIDI）→ 旋律主音放在 ${baseMidi}（${midiToHz(baseMidi).toFixed(0)}Hz），覆盖 ${bestCover}/${need}`);

// 贪心分配：每个音保留**一串**按"稳定性得分 − 移调代价"排序的候选，
// 合成时逐个尝试直到成功——个别音节重合成后可能检测不到浊音，不能因此整首失败。
const notes = DEGREES.map(([semi, beats], k) => ({ midi: baseMidi + semi, beats, index: k }));
const pool = cands.slice();
const ranked = new Array(need).fill(null);
const order = notes.map((n, k) => {
  const hz = midiToHz(n.midi);
  return { k, count: pool.filter((u) => feasible(u, hz, n.beats)).length };
}).sort((a, b) => a.count - b.count).map((o) => o.k);
const KEEP = 5;
for (const k of order) {
  const hz = midiToHz(notes[k].midi);
  const scored = [];
  for (let i = 0; i < pool.length; i += 1) {
    const u = pool[i];
    if (!feasible(u, hz, notes[k].beats)) continue;
    scored.push({ i, val: score(u) - 0.08 * Math.abs(12 * Math.log2(hz / u.f0Median)) });
  }
  if (!scored.length) { console.error(`第 ${k} 音找不到可用音节`); process.exit(1); }
  scored.sort((a, b) => b.val - a.val);
  ranked[k] = scored.slice(0, KEEP).map((s) => pool[s.i]);
  // 首选音节从池里移除，避免不同音复用同一段音频
  pool.splice(scored[0].i, 1);
}
const picked = ranked.map((list) => list[0]);
picked.forEach((u, k) => { u.index = k; });
const shiftNeeded = picked.map((u, k) => 12 * Math.log2(midiToHz(notes[k].midi) / u.f0Median));
const maxAbsShift = Math.max(...shiftNeeded.map(Math.abs));
console.log(`  所需移调：中位 ${shiftNeeded.slice().sort((a, b) => a - b)[shiftNeeded.length >> 1].toFixed(1)} 半音，最大 ${maxAbsShift.toFixed(1)} 半音`);

// 5) 旋律时间线（BPM 已在选音节前确定）
let startBeat = 0;
const melodyNotes = notes.map((n) => { const o = { midi: n.midi, startBeat, durBeat: n.beats * 0.92 }; startBeat += n.beats; return o; });
const song = { bpm, totalBeats: TOTAL_BEATS, notes: melodyNotes, sampleRate: SR };
const melody = { contractVersion: 'v2', bpm, notes: melodyNotes };

const matched = matchUnits({ [tag]: picked }, melody, { bpm, maxShiftSemitones: 9, maxNotes: need, timeoutMs: 5000 });
if (matched.ok === false) { console.error('匹配失败：', matched.code, matched.message); process.exit(1); }
console.log(`  匹配成功，代价 ${matched.totalCost.toFixed(2)}，节点 ${matched.stats.nodes}`);

// 6) 逐音变调 + 拼装：每个音按候选顺序逐个尝试，直到合成成功
const stems = [], errs = [], rows = [];
let retried = 0;
const usedUnits = new Array(need).fill(null);
for (let k = 0; k < need; k += 1) {
  const note = melody.notes[k];
  const target = midiToHz(note.midi);
  const dur = note.durBeat * beatSec;
  let done = null, lastErr = null, triedUnits = 0;
  for (const unit of ranked[k]) {
    triedUnits += 1;
    const res = renderSyllable(unit, target, dur, SR, { engine: 'vocoder2' });
    if (res.ok === false) { lastErr = `${res.code} ${res.message}`; continue; }
    done = { unit, res };
    break;
  }
  if (!done) { console.error(`第 ${k} 音：${triedUnits} 个候选全部失败（最后：${lastErr}）`); process.exit(1); }
  if (triedUnits > 1) retried += 1;
  usedUnits[k] = done.unit;
  stems.push({ noteIndex: k, samples: done.res.signal });
  const measured = unitFeatures({ samples: done.res.coreSamples }, SR).f0Median || 0;
  const e = measured > 0 ? 1200 * Math.log2(measured / target) : NaN;
  if (Number.isFinite(e)) errs.push(Math.abs(e));
  rows.push({
    note: k, midi: note.midi, target: +target.toFixed(1), srcF0: +done.unit.f0Median.toFixed(1),
    shift: +(12 * Math.log2(target / done.unit.f0Median)).toFixed(1),
    errCents: Number.isFinite(e) ? +e.toFixed(1) : null, durSec: +dur.toFixed(3), candidatesTried: triedUnits,
  });
}
if (retried) console.log(`  ${retried} 个音用到了备选音节`);
const assignments = usedUnits.map((u, k) => ({ noteIndex: k, takeId: tag, unitIndex: k }));

const rendered = renderSong(assignments, stems, song, { sampleRate: SR, droneGain: 0, voiceGain: 0.8 });
const polished = tuneStem(rendered.mix, SR, { reverb: true });
const outSig = polished.ok ? polished.signal : rendered.mix;
fs.writeFileSync(path.join(OUT, `${tag}.wav`), encodeWav([outSig], SR));
fs.writeFileSync(path.join(OUT, `${tag}-dry.wav`), encodeWav([rendered.mix], SR));

errs.sort((a, b) => a - b);
console.log('\n=== 结果 ===');
console.log(`  音高绝对误差：中位 ${errs[errs.length >> 1].toFixed(2)} 音分，最大 ${errs.at(-1).toFixed(2)} 音分（${errs.length}/${need} 个音可测）`);
console.log(`  时长 ${(outSig.length / SR).toFixed(2)}s，峰值 ${peak(outSig).toFixed(3)}`);
console.log(`  成品：output/long/${tag}.wav（加混响） / ${tag}-dry.wav（干声）`);
fs.writeFileSync(path.join(OUT, `${tag}.json`), JSON.stringify({
  generatedAt: new Date().toISOString(), source: srcArg, bpm, totalBeats: TOTAL_BEATS,
  baseMidi, medianF0: +medF0.toFixed(1), rows,
  pitch: { medianCents: +errs[errs.length >> 1].toFixed(2), maxCents: +errs.at(-1).toFixed(2), measured: errs.length },
  durationSec: +(outSig.length / SR).toFixed(2), peak: +peak(outSig).toFixed(3),
}, null, 2), 'utf8');
