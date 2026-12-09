// 职责：生成"人声+伴奏"标准测试混合（带干净人声真值），供 check-separate.mjs 复算 SI-SDR。
// 伴奏类型假设（分离器只能看到 mix，看不到这里的任何一条伴奏波形）：
//   1) 稳态正弦铺底：根音 + 泛音，整段不变；
//   2) 三和弦：每 changeSec 换一次，带少量泛音；
//   3) 鼓点：底鼓（下滑正弦 + 噪声）、军鼓（带通噪声脉冲）、踩镲（高频噪声脉冲）。
// 人声用 synthVowel（加法合成，真值 f0 已知），再叠一个变速颤音让 f0 随时间变化。
// 直接运行会把每条混合写成 WAV（output/separate-mix/），import 则只返回内存数据。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWav } from '../core/voice/dsp.js';
import { synthVowel } from '../core/voice/synth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
export const OUT_DIR = path.join(ROOT, 'output', 'separate-mix');

export const SR = 22050;

const FORM = {
  a: [[800, 180, 1.0], [1200, 220, 0.6], [2600, 260, 0.3]],
  e: [[500, 160, 1.0], [1800, 210, 0.5], [2500, 250, 0.3]],
  i: [[300, 150, 1.0], [2300, 210, 0.5], [3000, 250, 0.3]],
  o: [[500, 170, 1.0], [900, 210, 0.6], [2400, 250, 0.3]],
  u: [[350, 150, 1.0], [800, 180, 0.5], [2300, 250, 0.3]],
};

export const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

function rmsOf(x) {
  let s = 0;
  for (let i = 0; i < x.length; i += 1) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}

/** 确定性伪随机（LCG），返回 [-0.5, 0.5)。 */
function lcg(seed) {
  let s = seed;
  return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff - 0.5; };
}

/** 变速重采样做颤音：平均速率 1，瞬时 f0 = 原 f0 × 2^(depth·sin/1200)。 */
export function applyVibrato(x, sr, depthCents, rateHz) {
  const out = new Float32Array(x.length);
  let pos = 0;
  for (let i = 0; i < x.length; i += 1) {
    const ratio = 2 ** ((depthCents * Math.sin((2 * Math.PI * rateHz * i) / sr)) / 1200);
    const i0 = Math.floor(pos);
    const fr = pos - i0;
    const a = x[i0] ?? 0;
    const b = x[i0 + 1] ?? 0;
    out[i] = a + (b - a) * fr;
    pos += ratio;
  }
  return out;
}

/** 一条人声 take：逐音节合成，timeline 给出每个音节的起止与真值 f0。 */
export function vocalTrack(notes, vowels, { syl = 0.5, gap = 0.08, vibratoCents = 25, vibratoHz = 5.5 } = {}) {
  const total = Math.round(notes.length * (syl + gap) * SR);
  const out = new Float32Array(total);
  const timeline = [];
  notes.forEach((midi, k) => {
    const f0 = midiToHz(midi);
    const raw = synthVowel({ f0, durSec: syl, formants: FORM[vowels[k % vowels.length]] });
    const sig = vibratoCents ? applyVibrato(raw, SR, vibratoCents, vibratoHz) : raw;
    const at = Math.round(k * (syl + gap) * SR);
    for (let i = 0; i < sig.length && at + i < total; i += 1) out[at + i] += sig[i];
    timeline.push({ startSec: at / SR, endSec: (at + sig.length) / SR, f0Hz: f0, midi });
  });
  return { signal: out, timeline };
}

/** 稳态正弦铺底：根音 + harmonics 次泛音，幅度 1/h^tilt，整段不变。 */
export function padTrack(n, { rootHz = 110, harmonics = 10, tilt = 1.0 } = {}) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / SR;
    let s = 0;
    for (let h = 1; h <= harmonics; h += 1) s += Math.sin(2 * Math.PI * h * rootHz * t) / h ** tilt;
    out[i] = s;
  }
  return out;
}

/** 三和弦：chords 为 MIDI 三元组数组，每 changeSec 换一次，换和弦处 30ms 淡入淡出。 */
export function chordTrack(n, { chords, changeSec = 1.74, harmonics = 6, tilt = 1.2 } = {}) {
  const out = new Float32Array(n);
  const segLen = Math.round(changeSec * SR);
  const fade = Math.round(0.03 * SR);
  for (let i = 0; i < n; i += 1) {
    const seg = Math.floor(i / segLen);
    const chord = chords[seg % chords.length];
    const local = i - seg * segLen;
    const env = Math.min(1, local / fade) * Math.min(1, (segLen - local) / fade);
    const t = i / SR;
    let s = 0;
    for (const midi of chord) {
      const f = midiToHz(midi);
      for (let h = 1; h <= harmonics; h += 1) {
        if (h * f > 5000) break;
        s += Math.sin(2 * Math.PI * h * f * t) / h ** tilt;
      }
    }
    out[i] = s * env;
  }
  return out;
}

/** 鼓点：底鼓（下滑正弦 + 噪声）、军鼓（带通噪声脉冲）、踩镲（高频噪声脉冲）。 */
export function drumTrack(n, { bpm = 90, seed = 99 } = {}) {
  const out = new Float32Array(n);
  const rand = lcg(seed);
  const beat = Math.round((60 / bpm) * SR);
  const addBurst = (at, len, gain, shape) => {
    for (let i = 0; i < len && at + i < n; i += 1) out[at + i] += gain * shape(i / len, i);
  };
  const kick = (at) => {
    addBurst(at, Math.round(0.18 * SR), 1.0, (u, i) => {
      const f = 50 + 70 * Math.exp(-i / (0.03 * SR));
      return Math.sin(2 * Math.PI * f * (i / SR)) * Math.exp(-u * 5) + 0.25 * rand() * Math.exp(-u * 12);
    });
  };
  const snare = (at) => {
    addBurst(at, Math.round(0.12 * SR), 0.8, (u) => {
      const w = rand();
      return w * Math.exp(-u * 6);
    });
  };
  const hat = (at) => {
    addBurst(at, Math.round(0.04 * SR), 0.35, (u) => {
      const w = rand();
      return w * Math.exp(-u * 8);
    });
  };
  for (let b = 0; b * beat < n; b += 1) {
    const at = b * beat;
    if (b % 2 === 0) kick(at); else snare(at);
    hat(at);
    hat(at + Math.round(beat / 2));
  }
  return out;
}

function scaleTo(x, targetRms) {
  const g = targetRms / Math.max(1e-9, rmsOf(x));
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i += 1) out[i] = x[i] * g;
  return out;
}

/**
 * 组一条混合：人声 ref + 伴奏 acc，伴奏整体 RMS 相对人声为 levelDb。
 * 返回 { id, desc, sr, mix, ref, acc, timeline, levelDb }。
 */
export function buildMix({ id, desc, notes, vowels, chords, padRootHz = 110, levelDb = 0, vibratoCents = 25, syl = 0.5, gap = 0.08 }) {
  const { signal: ref, timeline } = vocalTrack(notes, vowels, { syl, gap, vibratoCents });
  const n = ref.length;
  const pad = padTrack(n, { rootHz: padRootHz });
  const chord = chordTrack(n, { chords, changeSec: Math.round(3 * (syl + gap) * SR) / SR });
  const drums = drumTrack(n);
  // 三条伴奏按固定比例合成一条"伴奏总线"（铺底 0.45、和弦 0.35、鼓 0.20 的幅度权重），再整体定标。
  const acc = new Float32Array(n);
  for (let i = 0; i < n; i += 1) acc[i] = 0.45 * pad[i] + 0.35 * chord[i] + 0.2 * drums[i];
  const accScaled = scaleTo(acc, rmsOf(ref) * 10 ** (levelDb / 20));
  const mix = new Float32Array(n);
  for (let i = 0; i < n; i += 1) mix[i] = ref[i] + accScaled[i];
  return { id, desc, sr: SR, mix, ref, acc: accScaled, timeline, levelDb, padRootHz };
}

const MELODY_A = [64, 67, 69, 72, 74, 72, 69, 67, 64, 62, 64, 67];
const MELODY_HARD = [57, 57, 69, 69, 57, 69, 57, 69, 57, 57, 69, 69]; // A3/A4：与 110Hz 铺底的偶次泛音重合
const VOWELS = ['a', 'e', 'i', 'o', 'u'];
const CHORDS_C = [[48, 52, 55], [45, 48, 52], [41, 45, 48], [43, 47, 50]]; // C  Am  F  G（三和弦）
const CHORDS_ALT = [[45, 48, 52], [41, 45, 48], [48, 52, 55], [43, 47, 50]]; // Am F  C  G

/** 标准测试集：每条都带干净人声真值。 */
export function buildMixes() {
  return [
    buildMix({ id: 'std-0dB', desc: '标准旋律 + 110Hz 铺底 + C/Am/F/G 和弦 + 鼓，伴奏与人声等功率', notes: MELODY_A, vowels: VOWELS, chords: CHORDS_C, levelDb: 0 }),
    buildMix({ id: 'std+3dB', desc: '同上，伴奏比人声高 3dB', notes: MELODY_A, vowels: VOWELS, chords: CHORDS_C, levelDb: 3 }),
    buildMix({ id: 'alt-0dB', desc: '换根音（98Hz）与和弦进行，检验不依赖特定频率', notes: MELODY_A, vowels: VOWELS, chords: CHORDS_ALT, padRootHz: 98, levelDb: 0 }),
    buildMix({ id: 'hard-0dB', desc: '人声 f0 落在铺底泛音上（A3/A4 vs 110Hz 铺底），谐波完全重合', notes: MELODY_HARD, vowels: VOWELS, chords: CHORDS_C, levelDb: 0 }),
  ];
}

/** 干净人声（无伴奏、无颤音 / 带颤音），用于 S3 误伤测试。 */
export function buildCleanVocals() {
  return [
    { id: 'clean-steady', signal: vocalTrack(MELODY_A, VOWELS, { vibratoCents: 0 }).signal },
    { id: 'clean-vibrato', signal: vocalTrack(MELODY_A, VOWELS, { vibratoCents: 25 }).signal },
  ];
}

function writeWav(file, samples) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, encodeWav([samples], SR));
  return file;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log('=== 生成"人声+伴奏"测试混合 ===');
  for (const m of buildMixes()) {
    const mixFile = writeWav(path.join(OUT_DIR, `${m.id}-mix.wav`), m.mix);
    const refFile = writeWav(path.join(OUT_DIR, `${m.id}-ref.wav`), m.ref);
    const accFile = writeWav(path.join(OUT_DIR, `${m.id}-acc.wav`), m.acc);
    const info = {
      id: m.id, desc: m.desc, sampleRate: SR, levelDb: m.levelDb, padRootHz: m.padRootHz,
      durationSec: +(m.mix.length / SR).toFixed(3),
      rms: { mix: +rmsOf(m.mix).toFixed(5), ref: +rmsOf(m.ref).toFixed(5), acc: +rmsOf(m.acc).toFixed(5) },
      timeline: m.timeline.map((t) => ({ ...t, startSec: +t.startSec.toFixed(3), endSec: +t.endSec.toFixed(3), f0Hz: +t.f0Hz.toFixed(2) })),
      files: { mix: path.relative(ROOT, mixFile), ref: path.relative(ROOT, refFile), acc: path.relative(ROOT, accFile) },
    };
    fs.writeFileSync(path.join(OUT_DIR, `${m.id}.json`), JSON.stringify(info, null, 2), 'utf8');
    console.log(`  ${m.id}：${m.desc}`);
    console.log(`    ${info.durationSec}s，RMS 混合 ${info.rms.mix} / 人声 ${info.rms.ref} / 伴奏 ${info.rms.acc} → ${info.files.mix}`);
  }
  for (const c of buildCleanVocals()) {
    const file = writeWav(path.join(OUT_DIR, `${c.id}.wav`), c.signal);
    console.log(`  ${c.id}：干净人声 → ${path.relative(ROOT, file)}`);
  }
  console.log(`\n完成：${path.relative(ROOT, OUT_DIR)}/`);
}
