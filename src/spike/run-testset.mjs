// 职责：标准测试集上的端到端管线——降噪 →（可选）分离 → 切分 → 匹配 → 变调 → 拼装 → 调音。
// 每条测试素材生成一首歌，产物写 output/web2/，汇总写 output/web2/summary.json。
// 用法：node src/spike/run-testset.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, peak } from '../core/voice/dsp.js';
import { segmentTake, unitFeatures } from '../core/analyze.mjs';
import { matchUnits } from '../core/match.mjs';
import { renderSyllable, tuneStem } from '../core/tune.mjs';
import { renderSong } from '../core/render.mjs';
import { denoise } from '../core/voice/denoise.mjs';
import { separate } from '../core/voice/separate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'output', 'web2');
fs.mkdirSync(OUT, { recursive: true });

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', '测试数据清单.json'), 'utf8'));
const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);
const PENTA_HI = [64, 67, 69, 72, 74], PENTA_LO = [52, 55, 57, 60, 62];
const SR = 22050;
const WIN_SEC = 6;

/** 动态规划切 8 段：段长 0.40~0.88s，切点落在能量谷。 */
function dpBounds(win) {
  const hop = Math.round(0.01 * SR), env = [];
  for (let off = 0; off + hop <= win.length; off += hop) {
    let e = 0;
    for (let i = 0; i < hop; i += 1) e += win[off + i] * win[off + i];
    env.push(Math.sqrt(e / hop));
  }
  const L = Math.min(600, env.length - 1), K = 8, MIN = 40, MAX = 88;
  const dp = Array.from({ length: K + 1 }, () => new Float64Array(L + 1).fill(Infinity));
  const pre = Array.from({ length: K + 1 }, () => new Int32Array(L + 1).fill(-1));
  dp[0][0] = 0;
  for (let k = 1; k <= K; k += 1) for (let p = MIN; p <= L; p += 1) {
    for (let q = p - MIN; q >= Math.max(0, p - MAX); q -= 1) {
      if (dp[k - 1][q] === Infinity) continue;
      const c = dp[k - 1][q] + env[Math.min(env.length - 1, p)];
      if (c < dp[k][p]) { dp[k][p] = c; pre[k][p] = q; }
    }
  }
  if (dp[K][L] === Infinity) return null;
  const cuts = [];
  let p = L;
  for (let k = K; k >= 1; k -= 1) { cuts.push(p); p = pre[k][p]; }
  cuts.push(0);
  return cuts.reverse().map((c) => +(c * 0.01).toFixed(2));
}

/**
 * 单元修复：
 * 1) 坏单元（无基频/浊音比 <0.4）用最近的可用单元替换；
 * 2) f0 离群（偏离全体中位超过 9 半音，几乎一定是次谐波/倍频误判）按八度修正回合理范围，
 *    否则量化到五声音阶时移调会超过匹配器的 9 半音上限而整个候选被剔除。
 */
function repairUnits(units) {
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
  }
  const f0s = units.map((u) => u.f0Median).filter((v) => v > 0).sort((a, b) => a - b);
  const med = f0s[f0s.length >> 1];
  if (med > 0) {
    for (let i = 0; i < units.length; i += 1) {
      const u = units[i];
      if (!(u.f0Median > 0)) continue;
      let f = u.f0Median;
      while (Math.abs(12 * Math.log2(f / med)) > 9 && f >= 60) f = f < med ? f * 2 : f / 2;
      if (f === u.f0Median) continue;
      // 只有当新 f0 在音频里真的有谱支持时，八度修正才成立（那是 YIN 误判）；
      // 否则这一段本身就是低频环境噪声，不是可用音节——用邻居替换。
      if (hasSpectralSupport(u.samples, f)) {
        const ratio = f / u.f0Median;
        u.f0Median = f;
        for (let j = 0; j < u.f0Frames.length; j += 1) if (u.f0Frames[j] > 0) u.f0Frames[j] *= ratio;
      } else {
        let s = -1;
        for (let d = 1; d < units.length; d += 1) {
          if (i - d >= 0 && ok[i - d] && units[i - d] !== u) { s = i - d; break; }
          if (i + d < units.length && ok[i + d] && units[i + d] !== u) { s = i + d; break; }
        }
        if (s >= 0) { units[i] = { ...units[s], index: i, samples: units[s].samples }; ok[i] = true; }
      }
    }
  }
  return units;
}

/** 判断音频在 f0 及其 2、3 次谐波处是否有明显谱峰（相对全谱中位）。 */
function hasSpectralSupport(x, f0) {
  const frame = 2048, half = frame / 2, binHz = SR / frame;
  const mag = new Float64Array(half + 1);
  const n = Math.min(x.length, frame);
  for (let i = 0; i < n; i += 1) mag[0] += x[i];
  for (let k = 1; k <= half; k += 1) {
    let re = 0, im = 0;
    const w = (2 * Math.PI * k) / frame;
    for (let i = 0; i < n; i += 1) { const s = x[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frame - 1))); re += s * Math.cos(w * i); im -= s * Math.sin(w * i); }
    mag[k] = Math.hypot(re, im);
  }
  const sorted = Array.from(mag).sort((a, b) => a - b);
  const floor = sorted[sorted.length >> 1] || 1e-12;
  let hits = 0;
  for (let h = 1; h <= 3; h += 1) {
    const k = Math.round((h * f0) / binHz);
    if (k <= 0 || k > half) continue;
    if (mag[k] >= 6 * floor) hits += 1;
  }
  return hits >= 2;
}

/**
 * 短语模式：真实语音常是一串短句（0.7~0.8s）而不是一段连续长句，
 * 此时"6 秒窗口里切 8 个连续音节"必然失败。改为：
 *   1) 用降噪器的语音存在概率定位活跃段；
 *   2) 每个活跃段内按 ~0.30s 切音节；
 *   3) 过滤掉浊音比低或 f0 离谱的；
 *   4) 从全片挑 8 个最稳的音节，按顺序编号后去匹配旋律。
 * 音节不必在源里相邻——这正是"一句话合唱团"该有的鲁棒性。
 */
function tryPhraseMode(item, src, analysis, presence, presenceHopSec) {
  const regions = [];
  let start = -1;
  for (let i = 0; i < presence.length; i += 1) {
    if (presence[i] > 0.5) { if (start < 0) start = i; }
    else if (start >= 0) { if ((i - start) * presenceHopSec >= 0.35) regions.push([start * presenceHopSec, i * presenceHopSec]); start = -1; }
  }
  if (start >= 0 && (presence.length - start) * presenceHopSec >= 0.35) regions.push([start * presenceHopSec, presence.length * presenceHopSec]);
  if (regions.length < 3) return { fail: `活跃段只有 ${regions.length} 个` };

  const cands = [];
  for (const [a, b] of regions) {
    const dur = b - a;
    const n = Math.max(1, Math.floor(dur / 0.30));
    for (let i = 0; i < n; i += 1) {
      const s = a + (dur * i) / n, e = a + (dur * (i + 1)) / n;
      const sa = Math.round(s * SR), sb = Math.round(e * SR);
      if (sb - sa < 0.08 * SR || sb > src.length) continue;
      const x = src.slice(sa, sb);
      const u = unitFeatures({ samples: x }, SR);
      if (u.ok === false) continue;
      const vr = u.voicedMask.reduce((p, c) => p + c, 0) / Math.max(1, u.voicedMask.length);
      if (vr < 0.4 || !(u.f0Median >= 80 && u.f0Median <= 400)) continue;
      const ax = analysis.slice(sa, sb);
      cands.push({ ...u, takeId: item.id, index: -1, startSample: sa, endSample: sb, samples: x, analysisSamples: ax, vr });
    }
  }
  if (cands.length < 8) return { fail: `可用音节只有 ${cands.length} 个` };

  // 取浊音比最高的 8 个，按时间排序后编号
  const picked = cands.slice().sort((p, q) => q.vr - p.vr).slice(0, 8).sort((p, q) => p.startSample - q.startSample);
  picked.forEach((u, i) => { u.index = i; });

  const f0s = picked.map((u) => u.f0Median).sort((a, b) => a - b);
  const medF0 = f0s[f0s.length >> 1] || 220;
  const PENTA = Math.abs(Math.log2(medF0 / 440)) < Math.abs(Math.log2(medF0 / 220)) ? PENTA_HI : PENTA_LO;
  const notes = picked.map((u) => {
    let best = PENTA[0], bd = Infinity;
    for (const m of PENTA) {
      const dd = Math.abs(1200 * Math.log2(u.f0Median / midiToHz(m)));
      if (dd < bd) { bd = dd; best = m; }
    }
    return best;
  });

  const beatSec = 60 / 90;
  const song = { bpm: 90, totalBeats: 8 * 0.9, notes: notes.map((m, k) => ({ midi: m, startBeat: k * 0.9, durBeat: 0.66 })), sampleRate: SR };
  const melody = { contractVersion: 'v2', bpm: 90, notes: song.notes };
  const matched = matchUnits({ [item.id]: picked }, melody, { bpm: 90, maxShiftSemitones: 9 });
  if (matched.ok === false) return { fail: `匹配：${matched.message}` };

  const stems = [], errs = [];
  for (const a of matched.assignments) {
    const note = melody.notes[a.noteIndex];
    const unit = picked[a.unitIndex];
    const target = midiToHz(note.midi);
    const res = renderSyllable(unit, target, note.durBeat * beatSec, SR, { engine: 'vocoder2' });
    if (res.ok === false) return { fail: `合成第 ${a.noteIndex} 音：${res.code} ${res.message}` };
    stems.push({ noteIndex: a.noteIndex, samples: res.signal });
    const measured = unitFeatures({ samples: res.coreSamples }, SR).f0Median || 0;
    if (measured > 0) errs.push(Math.abs(1200 * Math.log2(measured / target)));
  }
  if (errs.length < 8) return { fail: '音高测量不足 8 个' };

  const rendered = renderSong(matched.assignments, stems, song, { sampleRate: SR, droneGain: 0, voiceGain: 0.8 });
  const polished = tuneStem(rendered.mix, SR, { reverb: true });
  const outSig = polished.ok ? polished.signal : rendered.mix;
  errs.sort((a, b) => a - b);
  return {
    mode: 'phrase', windowStartSec: 0, regions: regions.length, candidates: cands.length,
    melody: notes.join(' '), medianF0: +medF0.toFixed(1),
    pitchMedianCents: +errs[errs.length >> 1].toFixed(2), pitchMaxCents: +errs.at(-1).toFixed(2),
    peak: +peak(outSig).toFixed(3), durationSec: +(outSig.length / SR).toFixed(2),
    signal: outSig, dry: rendered.mix,
  };
}

/** 用一个 6 秒窗口跑完整条链；成功返回结果对象，失败返回 { fail: '原因' }。 */
function tryWindow(item, src, analysis, off, winLen) {
  const fail = (why) => ({ fail: why });
  const win = src.subarray(off, off + winLen);
  const bounds = dpBounds(win);
  if (!bounds) return fail('DP 切分无解');
  const seg = segmentTake(win, SR, { takeId: item.id, expectedCount: 8, boundaries: bounds });
  if (seg.ok === false) return fail(`切分：${seg.message}`);
  const units = repairUnits(seg.units);
  const aWin = analysis.subarray(off, off + winLen);
  for (let i = 0; i < units.length; i += 1) {
    const a = Math.round(bounds[i] * SR), b = Math.round(bounds[i + 1] * SR);
    units[i].analysisSamples = aWin.slice(a, b);
  }

  const f0s = units.map((u) => u.f0Median).filter((v) => v > 0).sort((a, b) => a - b);
  const medF0 = f0s[f0s.length >> 1] || 220;
  const PENTA = Math.abs(Math.log2(medF0 / 440)) < Math.abs(Math.log2(medF0 / 220)) ? PENTA_HI : PENTA_LO;
  const notes = units.map((u) => {
    let best = PENTA[0], bd = Infinity;
    for (const m of PENTA) {
      const dd = Math.abs(1200 * Math.log2(u.f0Median / midiToHz(m)));
      if (dd < bd) { bd = dd; best = m; }
    }
    return best;
  });

  const beatSec = 60 / 90;
  const song = { bpm: 90, totalBeats: 8 * 0.9, notes: notes.map((m, k) => ({ midi: m, startBeat: k * 0.9, durBeat: 0.66 })), sampleRate: SR };
  const melody = { contractVersion: 'v2', bpm: 90, notes: song.notes };
  const matched = matchUnits({ [item.id]: units }, melody, { bpm: 90, maxShiftSemitones: 9 });
  if (matched.ok === false) return fail(`匹配：${matched.message}`);

  const stems = [], errs = [];
  for (const a of matched.assignments) {
    const note = melody.notes[a.noteIndex];
    const unit = units[a.unitIndex];
    const target = midiToHz(note.midi);
    const res = renderSyllable(unit, target, note.durBeat * beatSec, SR, { engine: 'vocoder2' });
    if (res.ok === false) return fail(`合成第 ${a.noteIndex} 音：${res.code} ${res.message}`);
    stems.push({ noteIndex: a.noteIndex, samples: res.signal });
    const measured = unitFeatures({ samples: res.coreSamples }, SR).f0Median || 0;
    if (measured > 0) errs.push(Math.abs(1200 * Math.log2(measured / target)));
  }
  if (errs.length < 8) return fail('音高测量不足 8 个');

  const rendered = renderSong(matched.assignments, stems, song, { sampleRate: SR, droneGain: 0, voiceGain: 0.8 });
  const polished = tuneStem(rendered.mix, SR, { reverb: true });
  const outSig = polished.ok ? polished.signal : rendered.mix;
  errs.sort((a, b) => a - b);
  return {
    windowStartSec: +(off / SR).toFixed(1), melody: notes.join(' '), medianF0: +medF0.toFixed(1),
    pitchMedianCents: +errs[errs.length >> 1].toFixed(2), pitchMaxCents: +errs.at(-1).toFixed(2),
    peak: +peak(outSig).toFixed(3), durationSec: +(outSig.length / SR).toFixed(2),
    signal: outSig, dry: rendered.mix,
  };
}

const summary = [];
for (const item of manifest.sources) {
  const wav = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, item.file))));
  const raw = wav.channels[0];
  const row = { id: item.id, kind: item.kind, label: item.label };

  const d = denoise(raw, SR, { mode: 'full' });
  if (d.ok === false) { row.error = `降噪失败：${d.message}`; summary.push(row); continue; }
  row.denoise = { nsrDb: +(d.stats?.globalNsrDb ?? 0).toFixed(2), bypass: +(d.stats?.bypass ?? 0).toFixed(3), meanGain: +(d.stats?.meanGain ?? 0).toFixed(3) };

  const sep = separate(d.signal, SR, { mode: 'auto' });
  if (sep.ok === false) { row.error = `分离失败：${sep.message}`; summary.push(row); continue; }
  row.separate = { strength: +(sep.stats?.strength ?? 0).toFixed(3), accompaniment: +(sep.stats?.accompaniment ?? 0).toFixed(3) };
  const src = sep.signal, analysis = sep.analysis ?? d.signal;

  // 候选窗口按"浊音占比 + 能量"排序，逐个尝试，取第一个能完整出歌的。
  const winLen = Math.min(src.length, WIN_SEC * SR);
  const cands = [];
  for (let off = 0; off + winLen <= src.length; off += SR) {
    const probe = unitFeatures({ samples: src.subarray(off, off + winLen) }, SR);
    const vr = probe.ok === false ? 0 : probe.voicedMask.reduce((a, b) => a + b, 0) / Math.max(1, probe.voicedMask.length);
    let e = 0;
    for (let i = 0; i < winLen; i += 1) e += src[off + i] * src[off + i];
    cands.push({ off, score: vr + 0.02 * Math.log10(e / winLen + 1e-12) });
  }
  cands.sort((a, b) => b.score - a.score);

  let ok = null, tried = 0;
  const reasons = [];
  for (const c of cands.slice(0, 8)) {
    tried += 1;
    const r = tryWindow(item, src, analysis, c.off, winLen);
    if (!r.fail) { ok = r; break; }
    reasons.push(`@${(c.off / SR).toFixed(0)}s ${r.fail}`);
  }
  if (!ok) {
    // 窗口模式全失败 → 短语模式（音节可以来自不同的短句）
    const p = tryPhraseMode(item, src, analysis, d.presence, d.stats.presenceHopSec);
    if (!p.fail) { ok = p; console.log(`    窗口模式失败（${reasons.length} 个窗口），改用短语模式：${p.regions} 个活跃段、${p.candidates} 个候选音节`); }
    else reasons.push(`短语模式 ${p.fail}`);
  }
  if (!ok) { row.error = `窗口 ${tried} 个 + 短语模式均失败：${reasons.slice(0, 4).join('；')}`; summary.push(row); continue; }

  const { signal, dry, ...meta } = ok;
  fs.writeFileSync(path.join(OUT, `song-${item.id}.wav`), encodeWav([signal], SR));
  fs.writeFileSync(path.join(OUT, `song-${item.id}-dry.wav`), encodeWav([dry], SR));
  Object.assign(row, meta, { file: `output/web2/song-${item.id}.wav`, windowsTried: tried });
  summary.push(row);
  console.log(`  ${item.id.padEnd(18)} ${item.kind.padEnd(6)} 窗@${row.windowStartSec}s 旋律 ${row.melody.padEnd(16)} 音高 中位 ${row.pitchMedianCents} / 最大 ${row.pitchMaxCents} 音分  峰值 ${row.peak}`);
}

fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ generatedAt: new Date().toISOString(), sources: summary }, null, 2), 'utf8');
const failed = summary.filter((r) => r.error);
console.log(`\n完成 ${summary.length - failed.length}/${summary.length} 首；汇总 output/web2/summary.json`);
if (failed.length) { console.log('失败：'); failed.forEach((r) => console.log(`  ${r.id}: ${r.error}`)); }
