// 职责：频谱体检——用频带能量与短时响度对比"成品 vs 原曲"，回答"响度和音色差在哪一段"。
//
// 为什么单独写：现有指标里 `ltas` 只给一个相关度、`timbre` 只给逐音节的包络距离，
// 都不能回答"500Hz 以下多了 3dB、4kHz 少了 2dB"这种具体问题。这里做三件事：
//   1. 1/3 倍频程频带能量（原曲混音 vs 成品混音、原曲干声 vs 成品人声总线），给出逐带偏差；
//   2. 短时响度（400ms 窗、75% 重叠）的分位数分布，比单一 RMS 更接近"听起来多响"；
//   3. 谱质心 / 谱倾斜（dB/倍频程），描述"偏亮还是偏暗"。
//
// 用法：
//   node src/spike/spectral-audit.mjs [tag...]      # 默认 final song2 song3
//   node src/spike/spectral-audit.mjs final --json  # 机器可读

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, fft, nextPow2 } from '../core/voice/dsp.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const db = (v) => 10 * Math.log10(Math.max(v, 1e-20));

/** 把 1..Nyquist 划成 1/3 倍频程带（以 1000Hz 为中心，覆盖 25Hz~16kHz）。 */
export function thirdOctaveBands(sampleRate, nBands = 31) {
  const bands = [];
  for (let i = 0; i < nBands; i += 1) {
    const fc = 1000 * 2 ** ((i - (nBands - 1) / 2) / 3);
    const lo = fc / 2 ** (1 / 6), hi = fc * 2 ** (1 / 6);
    if (hi > sampleRate / 2) break;
    bands.push({ fc: +fc.toFixed(1), lo, hi });
  }
  return bands;
}

/** 单通道 → 每带的能量（dB，未做 A 计权）。 */
function bandEnergies(x, sampleRate, frame = 2048, hop = 1024) {
  const bands = thirdOctaveBands(sampleRate);
  const acc = new Float64Array(bands.length);
  let frames = 0;
  const re = new Float64Array(frame), im = new Float64Array(frame);
  for (let off = 0; off + frame <= x.length; off += hop) {
    let e = 0;
    for (let i = 0; i < frame; i += 1) {
      const s = x[off + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frame - 1)));
      re[i] = s; im[i] = 0; e += s * s;
    }
    if (e < 1e-12) continue;
    fft(re, im, false);
    for (let k = 1; k < frame / 2; k += 1) {
      const hz = (k * sampleRate) / frame;
      const p = re[k] * re[k] + im[k] * im[k];
      for (let b = 0; b < bands.length; b += 1) {
        if (hz >= bands[b].lo && hz < bands[b].hi) { acc[b] += p; break; }
      }
    }
    frames += 1;
  }
  if (!frames) return bands.map((b) => ({ fc: b.fc, dB: null }));
  return bands.map((b, i) => ({ fc: b.fc, dB: +(db(acc[i] / frames)).toFixed(2) }));
}

/** 短时响度（K 计权简化：高通 38Hz + 高频搁架近似的 A 计权），返回分位数。 */
function shortTermLoudness(x, sampleRate, winSec = 0.4, hopSec = 0.1) {
  const N = Math.max(1, Math.round(winSec * sampleRate));
  const H = Math.max(1, Math.round(hopSec * sampleRate));
  // 简易 A 计权：用二阶高通 + 高频提升近似（只用于相对比较，不做绝对 LUFS 标定）
  const y = aWeight(x, sampleRate);
  const vals = [];
  for (let off = 0; off + N <= y.length; off += H) {
    let e = 0;
    for (let i = 0; i < N; i += 1) e += y[off + i] * y[off + i];
    vals.push(db(e / N));
  }
  if (!vals.length) return null;
  vals.sort((a, b) => a - b);
  const q = (p) => +vals[Math.min(vals.length - 1, Math.floor(vals.length * p))].toFixed(2);
  return { p10: q(0.1), p50: q(0.5), p90: q(0.9), n: vals.length };
}

/** RBJ 二阶节。 */
function biquad(x, sr, type, f0, gainDb = 0, q = 0.707) {
  const w0 = 2 * Math.PI * Math.min(f0, sr * 0.45) / sr;
  const cw = Math.cos(w0), sw = Math.sin(w0);
  const alpha = sw / (2 * q);
  const A = 10 ** (gainDb / 40);
  let b, a;
  if (type === 'highpass') {
    b = [(1 + cw) / 2, -(1 + cw), (1 + cw) / 2];
    a = [1 + alpha, -2 * cw, 1 - alpha];
  } else { // highshelf
    const s2 = 2 * Math.sqrt(A) * alpha;
    b = [A * ((A + 1) + (A - 1) * cw + s2), -2 * A * ((A - 1) + (A + 1) * cw), A * ((A + 1) + (A - 1) * cw - s2)];
    a = [(A + 1) - (A - 1) * cw + s2, 2 * ((A - 1) - (A + 1) * cw), (A + 1) - (A - 1) * cw - s2];
  }
  const out = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i += 1) {
    const v = x[i];
    const y = (b[0] * v + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2) / a[0];
    x2 = x1; x1 = v; y2 = y1; y1 = y; out[i] = y;
  }
  return out;
}

/** 近 A 计权：100Hz 高通 + 3kHz 起 +6dB 高频搁架。只用于**相对比较**，不做 IEC 绝对标定。 */
function aWeight(x, sr) {
  return biquad(biquad(x, sr, 'highpass', 100, 0, 0.707), sr, 'highshelf', 3000, 6, 0.707);
}

/** 谱质心与谱倾斜（按倍频程回归得到 dB/oct）。 */
function spectralShape(x, sampleRate, frame = 2048, hop = 1024) {
  let wsum = 0, msum = 0;
  const pts = [];
  const re = new Float64Array(frame), im = new Float64Array(frame);
  for (let off = 0; off + frame <= x.length; off += hop) {
    let e = 0;
    for (let i = 0; i < frame; i += 1) {
      const s = x[off + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frame - 1)));
      re[i] = s; im[i] = 0; e += s * s;
    }
    if (e < 1e-10) continue;
    fft(re, im, false);
    let num = 0, den = 0;
    for (let k = 1; k < frame / 2; k += 1) {
      const hz = (k * sampleRate) / frame;
      if (hz < 60 || hz > 12000) continue;
      const p = re[k] * re[k] + im[k] * im[k];
      num += hz * p; den += p;
    }
    if (den > 0) { wsum += num / den; msum += 1; }
    pts.push({ num, den });
  }
  const centroid = msum ? wsum / msum : null;
  // 倾斜：把频谱按倍频程分块求平均（dB），对 log2(f) 做最小二乘
  const bands = thirdOctaveBands(sampleRate, 31).map((b) => ({ ...b, e: 0, n: 0 }));
  const accs = bands.map(() => 0);
  let fr = 0;
  for (let off = 0; off + frame <= x.length; off += hop) {
    let e = 0;
    for (let i = 0; i < frame; i += 1) {
      const s = x[off + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frame - 1)));
      re[i] = s; im[i] = 0; e += s * s;
    }
    if (e < 1e-10) continue;
    fft(re, im, false);
    for (let k = 1; k < frame / 2; k += 1) {
      const hz = (k * sampleRate) / frame;
      for (let b = 0; b < bands.length; b += 1) {
        if (hz >= bands[b].lo && hz < bands[b].hi) { accs[b] += re[k] * re[k] + im[k] * im[k]; break; }
      }
    }
    fr += 1;
  }
  let sx = 0, sy = 0, sxx = 0, sxy = 0, n = 0;
  for (let b = 0; b < bands.length; b += 1) {
    if (!fr || accs[b] <= 0) continue;
    const yv = db(accs[b] / fr);
    if (yv < -80) continue;
    const xv = Math.log2(bands[b].fc);
    sx += xv; sy += yv; sxx += xv * xv; sxy += xv * yv; n += 1;
  }
  const tilt = n > 2 ? (n * sxy - sx * sy) / (n * sxx - sx * sx) : null;
  return { centroidHz: centroid === null ? null : Math.round(centroid), tiltDbPerOct: tilt === null ? null : +tilt.toFixed(2) };
}

const readWav = (p) => decodeWav(new Uint8Array(fs.readFileSync(p)));

export function analyzeSongFile(wavPath) {
  const w = readWav(wavPath);
  const x = w.channels[0];
  const bands = bandEnergies(x, w.sampleRate);
  return { sampleRate: w.sampleRate, durSec: +(x.length / w.sampleRate).toFixed(1), bands, loudness: shortTermLoudness(x, w.sampleRate), shape: spectralShape(x, w.sampleRate) };
}

/** 逐带比较两组频谱，返回每带差值（b 相对 a）。 */
export function compareBands(a, b) {
  const n = Math.min(a.bands.length, b.bands.length);
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const av = a.bands[i].dB, bv = b.bands[i].dB;
    if (av === null || bv === null) continue;
    // 任一侧接近静音时差值没有意义（实测会算出 −179dB 这种噪声），跳过
    if (av < -70 || bv < -70) continue;
    // 原曲是 22.05kHz、成品是 44.1kHz：11kHz 以上原曲没有内容，比较无意义
    if (a.bands[i].fc > 10000) continue;
    rows.push({ fc: a.bands[i].fc, a: av, b: bv, diff: +(bv - av).toFixed(2) });
  }
  return rows;
}

export function report(tag, rootDir = ROOT) {
  const j = JSON.parse(fs.readFileSync(path.join(rootDir, 'output', 'song', `${tag}.json`), 'utf8'));
  const mixOut = path.join(rootDir, 'output', 'song', `${tag}.wav`);
  const stemA = j.stems.accomp, stemV = j.stems.vocal;
  const orig = analyzeSongFile(path.join(rootDir, j.song));
  const out = analyzeSongFile(mixOut);
  const vOut = analyzeSongFile(path.join(rootDir, 'output', 'song', `${tag}-vocal.wav`));
  const vOrig = analyzeSongFile(stemV);
  const aOrig = analyzeSongFile(stemA);
  return {
    tag, song: j.song,
    mix: { orig, out },
    vocal: { orig: vOrig, out: vOut },
    accomp: { orig: aOrig },
    mixDiff: compareBands(orig, out),
    vocalDiff: compareBands(vOrig, vOut),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const asJson = process.argv.includes('--json');
  const tags = args.length ? args : ['final', 'song2', 'song3'];
  const all = tags.map((t) => report(t));
  if (asJson) { console.log(JSON.stringify(all, null, 1)); process.exit(0); }
  for (const r of all) {
    console.log(`\n=== ${r.tag}（${path.basename(r.song)}）===`);
    const lo = (o) => o.loudness ? `p10 ${o.loudness.p10} / p50 ${o.loudness.p50} / p90 ${o.loudness.p90} dB` : 'n/a';
    console.log(`  混音短时响度  原曲 ${lo(r.mix.orig)}`);
    console.log(`                成品 ${lo(r.mix.out)}`);
    console.log(`  谱形          原曲 质心 ${r.mix.orig.shape.centroidHz}Hz 倾斜 ${r.mix.orig.shape.tiltDbPerOct}dB/oct`);
    console.log(`                成品 质心 ${r.mix.out.shape.centroidHz}Hz 倾斜 ${r.mix.out.shape.tiltDbPerOct}dB/oct`);
    const bad = r.mixDiff.filter((x) => Math.abs(x.diff) > 3);
    console.log(`  混音逐带偏差 |Δ|>3dB 的频带：${bad.length ? bad.map((x) => `${x.fc}Hz ${x.diff > 0 ? '+' : ''}${x.diff}dB`).join('，') : '无'}`);
    const vb = r.vocalDiff.filter((x) => Math.abs(x.diff) > 3);
    console.log(`  人声逐带偏差 |Δ|>3dB 的频带：${vb.length ? vb.map((x) => `${x.fc}Hz ${x.diff > 0 ? '+' : ''}${x.diff}dB`).join('，') : '无'}`);
    const v = r.vocal;
    console.log(`  人声短时响度  原曲 ${lo(v.orig)}  →  成品 ${lo(v.out)}`);
    console.log(`  人声谱形      原曲 质心 ${v.orig.shape.centroidHz}Hz / 倾斜 ${v.orig.shape.tiltDbPerOct}  →  成品 ${v.out.shape.centroidHz}Hz / ${v.out.shape.tiltDbPerOct}`);
  }
}
