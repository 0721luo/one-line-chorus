// 职责：按频谱残差做"人声总线"的频响对齐——把成品人声的 1/3 倍频程能量拉到原曲人声干声上。
//
// 为什么需要它：实测第一首成品人声的谱质心是 686Hz，原曲干声是 2480Hz；
// 逐带看是"500Hz 以下多 12~24dB、1–5kHz 少 4~18dB"，听感就是**闷**。
// 变调链本身不该负责这件事（它只改音高），所以放在润色之后、入混音之前做一次**静态频响校正**。
//
// 保守原则（避免把"内容不同"当成"音色不同"过拟合）：
//   1. 先减去 250–4000Hz 的中位残差，只保留**相对形状**的偏差；
//   2. 残差做 3 带中值平滑，只保留跨带同向的趋势；
//   3. 每带增益限 [-4,+3]dB，且**同向累计**不超过 6dB；
//   4. 频带中心固定为 125/250/500/1k/2k/4k/8k，只用这 7 段，不做全频段拟合。

import { fft } from './dsp.js';

// 粗档：7 段固定中心（历史行为，保留以便对照）
const BAND_DEFS = [
  { fc: 125, q: 0.9 },
  { fc: 250, q: 0.9 },
  { fc: 500, q: 0.9 },
  { fc: 1000, q: 1.0 },
  { fc: 2000, q: 1.0 },
  { fc: 4000, q: 1.0 },
  { fc: 8000, q: 1.0 },
];

/** RBJ peaking filter（单段），返回新数组。 */
function peaking(x, sr, fc, gainDb, q = 1) {
  if (!gainDb || Math.abs(gainDb) < 0.05) return x;
  const A = 10 ** (gainDb / 40);
  const w0 = 2 * Math.PI * Math.min(fc, sr * 0.45) / sr;
  const cw = Math.cos(w0), sw = Math.sin(w0);
  const alpha = sw / (2 * q);
  const b0 = 1 + alpha * A, b1 = -2 * cw, b2 = 1 - alpha * A;
  const a0 = 1 + alpha / A, a1 = -2 * cw, a2 = 1 - alpha / A;
  const out = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i += 1) {
    const v = x[i];
    const y = (b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = v; y2 = y1; y1 = y; out[i] = y;
  }
  return out;
}

/** 单通道在固定频带上的能量（dB）。与 spectral-audit 用同一套带定义。 */
export function bandLevelsDb(x, sampleRate, bands, frame = 2048, hop = 1024) {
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
  if (!frames) return bands.map(() => null);
  return bands.map((_, i) => 10 * Math.log10(Math.max(1e-20, acc[i] / frames)));
}

/** 1/3 倍频程带走 1..Nyquist 的划分（与 spectral-audit 一致）。 */
export function bandsFor(sampleRate, nBands = 31) {
  const bands = [];
  for (let i = 0; i < nBands; i += 1) {
    const fc = 1000 * 2 ** ((i - (nBands - 1) / 2) / 3);
    const lo = fc / 2 ** (1 / 6), hi = fc * 2 ** (1 / 6);
    if (hi > sampleRate / 2) break;
    bands.push({ fc: +fc.toFixed(1), lo, hi });
  }
  return bands;
}

function median(a) {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[s.length >> 1] : 0;
}

/**
 * 依残差算 7 段增益。
 * @param {number[]} curDb 成品人声各带电平（dB）
 * @param {number[]} tgtDb 原曲干声各带电平（dB）
 * @param {Array<{fc:number}>} bands 与上面等长的带定义
 * @param {object} opts { bandGainMin=-4, bandGainMax=3, smooth=true }
 */
export function planBandGains(curDb, tgtDb, bands, opts = {}) {
  const lo = opts.bandGainMin ?? -4, hi = opts.bandGainMax ?? 3;
  const totalCap = opts.totalNegativeCap ?? -9;
  const r = bands.map((b, i) => (curDb[i] === null || tgtDb[i] === null ? null : curDb[i] - tgtDb[i]));
  // 参照区内（250–4000Hz）的中位残差：整条链的整体电平差不算"音色"，先减掉
  const refIdx = bands.map((b, i) => (b.fc >= 250 && b.fc <= 4000 && r[i] !== null ? r[i] : null)).filter((v) => v !== null);
  const ref = refIdx.length ? median(refIdx) : 0;
  let d = r.map((v) => (v === null ? null : v - ref));
  // 3 带中值平滑，只留跨带趋势
  if (opts.smooth !== false) {
    d = d.map((v, i) => {
      const win = [d[i - 1], v, d[i + 1]].filter((x) => x !== null);
      return win.length ? median(win) : v;
    });
  }
  // 取最近的带作为控制点（默认 7 段；opts.fine 时用 1/3 倍频程细档）
  const defs = opts.fine ? fineBandDefs(opts.fineLo ?? 100, opts.fineHi ?? 8000) : BAND_DEFS;
  const gains = defs.map((def) => {
    let best = null, bestD = Infinity;
    bands.forEach((b, i) => {
      const dd = Math.abs(Math.log2(b.fc / def.fc));
      if (d[i] !== null && dd < bestD) { bestD = dd; best = d[i]; }
    });
    if (best === null) return { fc: def.fc, q: def.q, gainDb: 0, residualDb: null };
    // 目标是把这个残差抵掉 3/4（抵满容易过冲，抵一半作用太弱——实测 0.5 时低频段几乎没动）
    const k = Number.isFinite(opts.amount) ? opts.amount : 0.75;
    const g = Math.max(lo, Math.min(hi, -k * best));
    return { fc: def.fc, q: def.q, gainDb: +g.toFixed(2), residualDb: +best.toFixed(2) };
  });
  // 同向累计限幅：避免低频连续几段一起 -4dB 把声音抽空
  const totalNeg = gains.reduce((s, g) => s + Math.min(0, g.gainDb), 0);
  if (totalNeg < totalCap) {
    // 系数必须落在 (0,1)：totalCap 与 totalNeg 都是负数，写成 totalCap / -totalNeg
    // 会得到 −0.75，把本应削弱的负增益**翻成正增益**（实测 −4dB → +3dB）。
    const scale = totalCap / totalNeg;
    for (const g of gains) if (g.gainDb < 0) g.gainDb = +(g.gainDb * scale).toFixed(2);
  }
  return gains;
}

/** RBJ low-shelf（浅低架衰减）。 */
function lowShelf(x, sr, fc, gainDb, S = 0.7) {
  if (!gainDb || Math.abs(gainDb) < 0.05) return x;
  const A = 10 ** (gainDb / 40);
  const w0 = 2 * Math.PI * Math.min(fc, sr * 0.45) / sr;
  const cw = Math.cos(w0), sw = Math.sin(w0);
  const alpha = (sw / 2) * Math.sqrt((A + 1 / A) * (1 / S - 1) + 2);
  const sq = 2 * Math.sqrt(A) * alpha;
  const b0 = A * ((A + 1) - (A - 1) * cw + sq);
  const b1 = 2 * A * ((A - 1) - (A + 1) * cw);
  const b2 = A * ((A + 1) - (A - 1) * cw - sq);
  const a0 = (A + 1) + (A - 1) * cw + sq;
  const a1 = -2 * ((A - 1) + (A + 1) * cw);
  const a2 = (A + 1) + (A - 1) * cw - sq;
  const out = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i += 1) {
    const v = x[i];
    const y = (b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = v; y2 = y1; y1 = y; out[i] = y;
  }
  return out;
}

/**
 * 低频浅低架：只削不补。
 * 为什么保留低架：低频过剩是"宽而缓"的形状（实测 +25dB 跨好几个带），
 * 用 peaking 一段段削会削成锯齿；低架更贴合这种形状。
 *
 * **不再有独立魔数**：增益直接沿用与 peaking 段相同的策略
 * （`−amount × 残差`，并受同一个 per-band 上限约束），
 * 这样整个 EQ 只有一套参数（amount / bandGainMin / bandGainMax / totalNegativeCap），
 * 不额外引入"为某一首歌调出来的"系（早先是 −0.18 倍、上限 −3.5dB，只为把 125Hz 收 1.6dB）。
 */
export function planLowShelf(gains, residual125Db, opts = {}) {
  if (!Number.isFinite(residual125Db) || residual125Db <= 0) {
    return { fc: 150, gainDb: 0, S: 0.7, residualDb: residual125Db };
  }
  const lo = opts.bandGainMin ?? -4;
  const amount = Number.isFinite(opts.amount) ? opts.amount : 0.75;
  const g = Math.max(lo, Math.min(0, -amount * residual125Db));
  return { fc: 150, gainDb: +g.toFixed(2), S: 0.7, residualDb: +residual125Db.toFixed(2) };
}

/** 把 7 段增益级联应用到信号上。 */

/** 应用低频浅低架。 */
export function applyLowShelf(x, sampleRate, shelf) {
  if (!shelf || Math.abs(shelf.gainDb) < 0.05) return x;
  return lowShelf(x, sampleRate, shelf.fc, shelf.gainDb, shelf.S);
}


export function applyBandGains(x, sampleRate, gains) {
  let out = x;
  for (const g of gains) {
    if (Math.abs(g.gainDb) < 0.05) continue;
    out = peaking(out, sampleRate, g.fc, g.gainDb, g.q);
  }
  return out;
}

/** 细档：100Hz–8kHz 的 1/3 倍频程控制点（约 19 段）。 */
export function fineBandDefs(loHz = 100, hiHz = 8000) {
  const out = [];
  for (let fc = loHz; fc <= hiHz * 1.001; fc *= 2 ** (1 / 3)) out.push({ fc: +fc.toFixed(1), q: 1.1 });
  return out;
}

export { BAND_DEFS };
