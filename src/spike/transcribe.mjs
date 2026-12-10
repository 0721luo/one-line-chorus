// 职责：从人声干声里"扒谱"——得到音符序列（音高 + 起止时间）。
// 做法：逐帧 f0（YIN + 八度消歧）→ 按音高跳变与能量谷切分 → 每个音符取中位 f0 并量化到半音。
// 用法：node src/spike/transcribe.mjs <人声.wav> [输出.json]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, stft } from '../core/voice/dsp.js';
import { pitchTrack, medianFilter } from '../core/voice/pitch.js';
import { resolveOctaveTrack } from '../core/voice/octave.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

export const TRANSCRIBE_DEFAULTS = {
  frameMs: 46,            // 窗长 46ms（低音区取长端）
  hopMs: 10,              // 步长 10ms
  f0Min: 70,
  f0Max: 1200,
  minNoteSec: 0.06,       // 短于 60ms 的不算音符
  pitchStepSemitones: 0.9,// 前后稳定区音高中位数相差 ≥0.9 半音视为换音
  pitchStepHoldSec: 0.04, // 新音高要保持 40ms 才切
  gapBridgeSec: 0.025,    // ≤25ms 的短掉帧，两侧同音时桥接
  energyValleyDb: 6,      // 能量谷比两侧低 6dB 也切
  voicedMinRatio: 0.5,    // 音符内浊音帧占比低于 0.5 的丢弃
  mergeGapSec: 0.04,      // 同音高相邻音符合并的间隔上限（太大容易吞掉同音重唱）
};

/**
 * @param {Float32Array} x 人声干声（单声道）
 * @param {number} sampleRate
 * @param {object} opts
 * @returns {{notes: object[], stats: object}}
 */
export function transcribe(x, sampleRate, opts = {}) {
  const o = { ...TRANSCRIBE_DEFAULTS, ...opts };
  // 帧长取 2 的幂（FFT 需要），按目标时长就近取值
  const pow2 = (v) => 2 ** Math.round(Math.log2(v));
  const frame = pow2((o.frameMs / 1000) * sampleRate);
  const hop = Math.max(1, Math.round((o.hopMs / 1000) * sampleRate));
  const hopSec = hop / sampleRate;

  const tr = pitchTrack(x, sampleRate, { frame, hop, band: [o.f0Min, o.f0Max] });
  const f0 = Float32Array.from(medianFilter(tr.f0, 3));
  resolveOctaveTrack(f0, x, sampleRate, { frame, hop });

  // 桥接短掉帧：≤gapBridgeSec 的清音段，两侧音高相差 <0.9 半音时填上（否则长音会被切碎）
  const gapFrames = Math.max(1, Math.round(o.gapBridgeSec / hopSec));
  for (let t = 1; t < f0.length; t += 1) {
    if (f0[t] > 0) continue;
    let e = t;
    while (e < f0.length && !(f0[e] > 0)) e += 1;
    if (e - t <= gapFrames && t > 0 && e < f0.length) {
      const a = f0[t - 1], b = f0[e];
      if (Math.abs(12 * Math.log2(b / a)) < o.pitchStepSemitones) {
        for (let k = t; k < e; k += 1) f0[k] = a + ((b - a) * (k - t + 1)) / (e - t + 1);
      }
    }
    t = e;
  }

  // 逐帧能量（dB）
  const energy = new Float32Array(f0.length);
  for (let t = 0; t < f0.length; t += 1) {
    const a = t * hop, b = Math.min(x.length, a + hop);
    let e = 0;
    for (let i = a; i < b; i += 1) e += x[i] * x[i];
    energy[t] = 10 * Math.log10(e / Math.max(1, b - a) + 1e-20);
  }

  const voiced = (t) => f0[t] > 0;
  // 稳定区中位数：取未来 hold 帧的中位数，与"已确认的当前音高"比较，
  // 而不是逐帧差——逐帧差会漏掉渐变的半音，也会被音高抖动切碎。
  const holdFrames = Math.max(2, Math.round(o.pitchStepHoldSec / hopSec));
  const medianOf = (a, b) => {
    const v = [];
    for (let t = a; t < b && t < f0.length; t += 1) if (f0[t] > 0) v.push(f0[t]);
    if (!v.length) return 0;
    v.sort((p, q) => p - q);
    return v[v.length >> 1];
  };

  const notes = [];
  let start = -1, curPitch = 0;
  const flush = (end) => {
    if (start < 0 || end <= start) return;
    const dur = (end - start) * hopSec;
    if (dur < o.minNoteSec) return;
    const vals = [];
    for (let t = start; t < end; t += 1) if (voiced(t)) vals.push(f0[t]);
    if (vals.length / (end - start) < o.voicedMinRatio || !vals.length) return;
    vals.sort((a, b) => a - b);
    const med = vals[vals.length >> 1];
    const midi = 69 + 12 * Math.log2(med / 440);
    let dev = 0;
    for (const val of vals) dev += Math.abs(12 * Math.log2(val / med));
    notes.push({
      startSec: +(start * hopSec).toFixed(3),
      durSec: +dur.toFixed(3),
      f0: +med.toFixed(2),
      midi: +midi.toFixed(2),
      midiRounded: Math.round(midi),
      cents: +((midi - Math.round(midi)) * 100).toFixed(0),
      voicedRatio: +(vals.length / (end - start)).toFixed(2),
      stabilityCents: +(dev / vals.length).toFixed(1),
    });
  };

  for (let t = 1; t < f0.length; t += 1) {
    if (start < 0) { if (voiced(t)) { start = t; curPitch = medianOf(t, t + holdFrames); } continue; }
    let cut = false;
    if (!voiced(t)) cut = true;
    else {
      const ahead = medianOf(t, t + holdFrames);
      if (ahead > 0 && curPitch > 0 && Math.abs(12 * Math.log2(ahead / curPitch)) >= o.pitchStepSemitones) {
        // 回标边界：新音高的稳定区从 t 开始
        cut = true;
        curPitch = ahead;
      }
    }
    if (!cut && t > start + 2) {
      const cur = energy[t];
      if (energy[t - 1] - cur >= o.energyValleyDb && energy[t - 2] - cur >= o.energyValleyDb) cut = true;
    }
    if (cut) { flush(t); start = voiced(t) ? t : -1; if (start >= 0 && curPitch <= 0) curPitch = medianOf(t, t + holdFrames); }
  }
  flush(f0.length);

  const merged = postProcess(notes, o);
  return {
    notes: merged,
    stats: {
      frames: f0.length, hopSec: +hopSec.toFixed(5),
      voicedFrames: f0.reduce((s, v) => s + (v > 0 ? 1 : 0), 0),
      rawNotes: notes.length,
      notes: merged.length,
      avgNoteSec: merged.length ? +(merged.reduce((s, n) => s + n.durSec, 0) / merged.length).toFixed(3) : 0,
    },
  };
}

/**
 * 后处理：量化 → 八度离群修复 → 同音高合并 → 丢弃短音。
 * 原始切分会把一个长音切成好几段（能量谷、音高抖动），也会留下孤立的八度误判。
 */
export function postProcess(notes, o = {}) {
  const minNoteSec = o.minNoteSec ?? 0.06;
  const mergeGapSec = o.mergeGapSec ?? 0.04;
  if (!notes.length) return [];

  // 1) 八度离群修复：与前后邻居相差约 12/24 半音的短音，吸附到邻居的八度
  const fixed = notes.map((n) => ({ ...n }));
  for (let i = 1; i + 1 < fixed.length; i += 1) {
    const prev = fixed[i - 1].midi, next = fixed[i + 1].midi, cur = fixed[i].midi;
    if (fixed[i].durSec > 0.25) continue;
    const neigh = (prev + next) / 2;
    const d = cur - neigh;
    if (Math.abs(Math.abs(d) - 12) < 1.5 || Math.abs(Math.abs(d) - 24) < 1.5) {
      const shift = d > 0 ? -12 * Math.round(d / 12) : -12 * Math.round(d / 12);
      fixed[i].midi = cur + shift;
      fixed[i].f0 = +(fixed[i].f0 * 2 ** (shift / 12)).toFixed(2);
      fixed[i].octaveFixed = true;
    }
  }

  // 2) 同音高（量化后）且间隔很小的相邻音符合并
  const merged = [];
  for (const n of fixed) {
    const last = merged[merged.length - 1];
    if (last && Math.round(last.midi) === Math.round(n.midi) && n.startSec - (last.startSec + last.durSec) <= mergeGapSec) {
      const totalDur = n.startSec + n.durSec - last.startSec;
      // 音高按时长加权
      const w1 = last.durSec, w2 = n.durSec;
      last.midi = (last.midi * w1 + n.midi * w2) / (w1 + w2);
      last.f0 = +(last.f0 * w1 + n.f0 * w2) / (w1 + w2);
      last.durSec = +totalDur.toFixed(3);
      last.voicedRatio = +((last.voicedRatio * w1 + n.voicedRatio * w2) / (w1 + w2)).toFixed(2);
      last.merged = (last.merged ?? 1) + 1;
    } else {
      merged.push({ ...n });
    }
  }

  // 3) 丢弃过短的音符
  return merged
    .filter((n) => n.durSec >= minNoteSec)
    .map((n) => ({ ...n, midi: +n.midi.toFixed(2), midiRounded: Math.round(n.midi), cents: +((n.midi - Math.round(n.midi)) * 100).toFixed(0) }));
}

/**
 * 逐字扒谱：把音符归到强制对齐得到的字上。
 * 一个字 = 一个音节 = 一个填入位置；字内的多个音符说明这一个字唱了多个音高（拖腔），
 * 取时长加权的中位音高作为这个字的目标音高。
 *
 * @param {{units:{text:string,start:number,end:number}[]}} aligned 原曲人声的字级时间戳
 * @param {object[]} notes transcribe() 得到的音符
 * @returns {object[]} 每个字一条：{text, startSec, durSec, midi, f0, noteCount, notes}
 */
export function charsFromAlignment(aligned, notes, opts = {}) {
  if (!aligned || !Array.isArray(aligned.units) || !aligned.units.length) return [];
  const out = [];
  for (const u of aligned.units) {
    const a = u.start, b = u.end;
    if (!(b > a)) continue;
    // 落在字的时间范围内的音符（重叠超过一半才算）
    const inside = notes.filter((n) => {
      const ov = Math.min(b, n.startSec + n.durSec) - Math.max(a, n.startSec);
      return ov > 0 && ov >= 0.5 * Math.min(n.durSec, b - a);
    });
    if (!inside.length) continue; // 这个字没有可用的浊音音符（清音/气声），不填
    let wsum = 0, msum = 0, f0sum = 0;
    for (const n of inside) { wsum += n.durSec; msum += n.midi * n.durSec; f0sum += n.f0 * n.durSec; }
    const midi = msum / wsum;
    out.push({
      text: u.text,
      startSec: +a.toFixed(3),
      durSec: +(b - a).toFixed(3),
      midi: +midi.toFixed(2),
      midiRounded: Math.round(midi),
      f0: +(f0sum / wsum).toFixed(2),
      noteCount: inside.length,
      notes: inside.map((n) => ({ startSec: n.startSec, durSec: n.durSec, midiRounded: n.midiRounded })),
    });
  }
  return out;
}

// ---- CLI ----
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const src = process.argv[2];
  const out = process.argv[3] ?? path.join(ROOT, 'output/transcribe.json');
  if (!src) { console.error('用法: node src/spike/transcribe.mjs <人声.wav> [输出.json]'); process.exit(2); }
  const w = decodeWav(new Uint8Array(fs.readFileSync(path.resolve(src))));
  const r = transcribe(w.channels[0], w.sampleRate);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ source: src, sampleRate: w.sampleRate, ...r }, null, 2), 'utf8');
  console.log(`扒谱完成：${r.notes.length} 个音符，平均 ${r.stats.avgNoteSec}s`);
  console.log('前 12 个音符：');
  for (const n of r.notes.slice(0, 12)) console.log(`  ${n.startSec.toFixed(2)}s +${n.durSec.toFixed(2)}s  ${n.f0}Hz  MIDI ${n.midiRounded}（${n.cents} 音分）稳定度 ${n.stabilityCents}`);
  console.log(`输出：${path.relative(ROOT, out)}`);
}
