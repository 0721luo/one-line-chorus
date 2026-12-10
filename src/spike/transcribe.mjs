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

  // 1b) 绝对音域兜底：**已废弃**。
  // 试过"取低于 700Hz 的音的中位作基准，把高出 1.75 倍的音逐次降八度"，
  // 结果第三首因为本身有大量 76~87Hz 的音（可能真实也可能八度偏低），
  // 基准被拉低到 ~150Hz，级联折叠把全曲中位压到 77Hz，整条旋律被毁。
  // 判断八度不能只看"相对中位"，得结合调性与和声上下文；在没有可靠方法前宁可不动。
  // 需要处理时用 --octave 显式指定或人工核对转录。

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
  const units = aligned.units.filter((u) => u.end > u.start);

  // 1) 音符**独占**分配到重叠最大的那个字——否则一个跨字的音符会被相邻两个字各算一次，
  //    导致同一个音高被唱两遍、时间轴上还互相重叠。
  const owner = new Array(notes.length).fill(-1);
  const bestOv = new Array(notes.length).fill(0);
  for (let i = 0; i < notes.length; i += 1) {
    const n = notes[i];
    const a = n.startSec, b = n.startSec + n.durSec;
    for (let j = 0; j < units.length; j += 1) {
      const ov = Math.min(b, units[j].end) - Math.max(a, units[j].start);
      if (ov > bestOv[i]) { bestOv[i] = ov; owner[i] = j; }
    }
  }

  // 2) 每个字收集属于自己的音符
  const perChar = units.map(() => []);
  for (let i = 0; i < notes.length; i += 1) {
    if (owner[i] >= 0 && bestOv[i] > 0) perChar[owner[i]].push(notes[i]);
  }

  // 3) 没有浊音音符的字（多为短促清音或气声）不再直接丢弃——
  //    把它并进前一个字的时间范围（首字则并进后一个字）。
  //    直接丢掉会在旋律上留下空洞，实测 156 个字里丢了 42 个（27%），
  //    听感上就是"唱着唱着断一下"。
  const merged = units.map((u, i) => ({ start: u.start, end: u.end, text: u.text, chars: [u.text], notes: perChar[i].slice() }));
  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 0; i < merged.length; i += 1) {
      if (merged[i].notes.length || merged.length === 1) continue;
      const prev = merged[i - 1], next = merged[i + 1];
      // 优先并进前一个字，其次后一个字
      const target = prev ?? next;
      if (!target) continue;
      target.start = Math.min(target.start, merged[i].start);
      target.end = Math.max(target.end, merged[i].end);
      target.chars.push(merged[i].text);
      merged[i].dropped = true;
    }
  }

  const out = [];
  for (const m of merged) {
    if (m.dropped || !m.notes.length) continue;
    // 多字合并后取时长加权音高
    let wsum = 0, msum = 0, f0sum = 0;
    for (const n of m.notes) { wsum += n.durSec; msum += n.midi * n.durSec; f0sum += n.f0 * n.durSec; }
    if (!(wsum > 0)) continue;
    const midi = msum / wsum;
    out.push({
      text: m.chars.join(''),
      startSec: +m.start.toFixed(3),
      durSec: +(m.end - m.start).toFixed(3),
      midi: +midi.toFixed(2),
      midiRounded: Math.round(midi),
      f0: +(f0sum / wsum).toFixed(2),
      noteCount: m.notes.length,
      chars: m.chars.length,
      notes: m.notes.map((n) => ({ startSec: n.startSec, durSec: n.durSec, midiRounded: n.midiRounded })),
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
