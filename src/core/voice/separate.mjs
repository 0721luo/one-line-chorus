// 职责：人声/伴奏分离——从"人声+结构化伴奏"混合里提取人声。
// 与 denoise.mjs 的分工：denoise 处理加性宽带噪声（噪声门）；这里处理结构化伴奏
// （稳态正弦铺底、和弦、鼓点），伴奏的"类型"可假设，但分离器只看到混合信号。
//
// 第 3 轮：相干稳态分量扣除 + 谐波显著度 f0 + 梳状维纳掩码。
//   1) 稳态背景（相干）：对每个频点用相邻帧相位差估计瞬时角频率 ω_k，
//      解调 D_τ = X_τ·e^{−jω_k(τ−t_c)} 后在 ≈1.5s 窗内取实部/虚部中值，
//      得到"不随时间变化"的复振幅 B_c(k)；背景 B(t,k) = B_c(k)·e^{jω_k(t−t_c)}。
//      残差 R = X − B 把铺底与和弦（稳态谐波）整体拿掉，即使它与人声谐波重合也只扣掉它自己。
//   2) f0：在 |R| 上做谐波显著度。得分 = (Σ_h w_h·m(h·f))/(Σ_h w_h)·亮度，
//      再乘"未被解释的次谐波"惩罚：1 − Σ_m (S(f/m) − S(f))/S(f/m)，m∈{2,3,4,5}，
//      S 为不加权谐波和——真 f0 的 f/m 处只有空位（惩罚≈0），2f/3f 的 f/m 处有真谐波（惩罚大）。
//   3) 第二遍背景：排除人声谐波所在的时频点后重估 B，避免把人声自己扣掉。
//   4) 冲击底噪 A_perc = |R| 沿频率的中值（鼓点、宽带噪声）。
//   5) 输出 = W_comb ⊙ max(0, 1 − A_perc²/|R|²) ⊙ R，W_comb 为随谐波次数加宽的高斯梳。

import { istft, stft } from './dsp.js';

const EPS = 1e-12;

/** 原地插入排序后取中值。 */
function medianInPlace(buf, n) {
  for (let i = 1; i < n; i += 1) {
    const v = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j -= 1; }
    buf[j + 1] = v;
  }
  return buf[n >> 1];
}

/** 沿频率方向的中值（每帧独立），用于估计宽带冲击/噪声底。 */
function freqMedian(mag, T, K, win) {
  const out = new Float32Array(T * K);
  const buf = new Float64Array(win);
  const half = win >> 1;
  for (let t = 0; t < T; t += 1) {
    const off = t * K;
    for (let k = 0; k < K; k += 1) {
      let n = 0;
      for (let d = -half; d <= half; d += 1) {
        const j = k + d;
        if (j < 0 || j >= K) continue;
        buf[n] = mag[off + j];
        n += 1;
      }
      out[off + k] = medianInPlace(buf, n);
    }
  }
  return out;
}

/**
 * 相干稳态背景估计。返回 { om, br, bi }（每粗栅格点每频点）：
 *   om = 相邻帧相位差（瞬时角频率），br/bi = 解调后复振幅的实部/虚部中值。
 * exclude[t*K+k] 为 1 的点不参与中值统计。
 */
function steadyCoherent(xr, xi, T, K, { step, halfWin, exclude = null, trimRatio = 0.3 }) {
  const coarse = Math.ceil(T / step);
  const om = new Float32Array(coarse * K);
  const br = new Float32Array(coarse * K);
  const bi = new Float32Array(coarse * K);
  const span = 2 * halfWin + 1;
  const bufR = new Float64Array(span);
  const bufI = new Float64Array(span);
  for (let c = 0; c < coarse; c += 1) {
    const tc = c * step;
    const t0 = Math.max(1, (c - halfWin) * step);
    const t1 = Math.min(T - 1, (c + halfWin) * step);
    for (let k = 0; k < K; k += 1) {
      let sr = 0;
      let si = 0;
      for (let t = t0; t <= t1; t += step) {
        const a = (t - 1) * K + k;
        const b = t * K + k;
        sr += xr[b] * xr[a] + xi[b] * xi[a];
        si += xi[b] * xr[a] - xr[b] * xi[a];
      }
      const w = Math.atan2(si, sr);
      const ur = Math.cos(w * step);
      const ui = -Math.sin(w * step);
      const d0 = Math.round((t0 - tc) / step);
      let cr = 1;
      let ci = 0;
      for (let d = 0; d < Math.abs(d0); d += 1) {
        const ncr = cr * ur - ci * ui;
        ci = cr * ui + ci * ur;
        cr = ncr;
      }
      if (d0 < 0) ci = -ci;
      let n = 0;
      for (let t = t0; t <= t1; t += step) {
        const idx = t * K + k;
        if (!exclude || !exclude[idx]) {
          bufR[n] = xr[idx] * cr - xi[idx] * ci;
          bufI[n] = xr[idx] * ci + xi[idx] * cr;
          n += 1;
        }
        const ncr = cr * ur - ci * ui;
        ci = cr * ui + ci * ur;
        cr = ncr;
      }
      const o = c * K + k;
      om[o] = w;
      if (n >= 3) {
        // 幅度最大的 trim 比例的点（人声谐波、鼓点）不参与平均，只保留"多数时间都在"的稳态分量
        const mags = new Float64Array(n);
        for (let i = 0; i < n; i += 1) mags[i] = Math.hypot(bufR[i], bufI[i]);
        const sorted = Float64Array.from(mags).sort();
        const cut = sorted[Math.min(n - 1, Math.floor(n * trimRatio))];
        let sr2 = 0;
        let si2 = 0;
        let m = 0;
        for (let i = 0; i < n; i += 1) {
          if (mags[i] <= cut) { sr2 += bufR[i]; si2 += bufI[i]; m += 1; }
        }
        if (m > 0) { br[o] = sr2 / m; bi[o] = si2 / m; }
      }
    }
  }
  return { om, br, bi, coarse, step };
}

/** 用相干背景做复数扣除，返回残差幅度 |X − B|（B 的模不超过 |X|，避免过扣）。 */
function coherentResidual(xr, xi, T, K, bg) {
  const res = new Float32Array(T * K);
  const { om, br, bi, coarse, step } = bg;
  for (let t = 0; t < T; t += 1) {
    const c = Math.min(coarse - 1, Math.max(0, Math.round(t / step)));
    const d = t - c * step;
    const off = t * K;
    const boff = c * K;
    for (let k = 0; k < K; k += 1) {
      const th = om[boff + k] * d;
      const cos = Math.cos(th);
      const sin = Math.sin(th);
      let brk = br[boff + k] * cos - bi[boff + k] * sin;
      let bik = br[boff + k] * sin + bi[boff + k] * cos;
      const xmag = Math.hypot(xr[off + k], xi[off + k]);
      const bmag = Math.hypot(brk, bik);
      if (bmag > xmag && bmag > EPS) { const g = xmag / bmag; brk *= g; bik *= g; }
      res[off + k] = Math.hypot(xr[off + k] - brk, xi[off + k] - bik);
    }
  }
  return res;
}

/**
 * 谐波显著度 f0 跟踪（在残差幅度谱上）。
 * 候选按 stepCents 栅格；norm(c) = Σ_h w_h·m(h f)/Σ_h w_h（w_h=1/√h，h 取到 topHz）；
 * 惩罚项用"次谐波候选 c−off_m 的不加权谐波和 S 与本候选 S 之差"衡量未被解释的能量。
 */
function trackF0(res, T, K, binHz, { fmin = 90, fmax = 800, stepCents = 10, topHz = 4200, highBandHz = 400, maxHarm = 32, voicedMin = 0.25 } = {}) {
  const nCand = Math.floor((1200 * Math.log2(fmax / fmin)) / stepCents) + 1;
  const cands = new Float64Array(nCand);
  for (let c = 0; c < nCand; c += 1) cands[c] = fmin * 2 ** ((c * stepCents) / 1200);
  const offs = [2, 3, 4, 5].map((m) => Math.round((1200 * Math.log2(m)) / stepCents));
  const S = new Float64Array(nCand);
  const norm = new Float64Array(nCand);
  const f0 = new Float32Array(T);
  const score = new Float32Array(T);
  const voiced = new Uint8Array(T);
  const frameSum = new Float64Array(T);
  for (let t = 0; t < T; t += 1) {
    const off = t * K;
    let total = 0;
    for (let k = 0; k < K; k += 1) total += res[off + k];
    frameSum[t] = total;
    if (total <= 1e-9) continue;
    for (let c = 0; c < nCand; c += 1) {
      const f = cands[c];
      let s = 0;
      let wsum = 0;
      let high = 0;
      let raw = 0;
      for (let h = 1; h <= maxHarm; h += 1) {
        const hz = h * f;
        if (hz >= topHz) break;
        const pos = hz / binHz;
        const k = Math.floor(pos);
        if (k >= K - 1) break;
        const fr = pos - k;
        const m = res[off + k] * (1 - fr) + res[off + k + 1] * fr;
        const w = 1 / Math.sqrt(h);
        s += w * m;
        wsum += w;
        raw += m;
        if (hz >= highBandHz) high += w * m;
      }
      const bright = s > 0 ? high / s : 0;
      S[c] = raw;
      norm[c] = wsum > 0 ? (s / wsum) * (0.5 + 0.5 * bright) : 0;
    }
    let best = -1;
    let bestScore = 0;
    for (let c = 0; c < nCand; c += 1) {
      let pen = 0;
      for (const o of offs) {
        const sub = c - o;
        if (sub < 0) continue;
        if (S[sub] > EPS) pen += Math.max(0, S[sub] - S[c]) / S[sub];
      }
      const sc = norm[c] * Math.max(0, 1 - pen);
      if (sc > bestScore) { bestScore = sc; best = c; }
    }
    if (best < 0) continue;
    f0[t] = cands[best];
    score[t] = bestScore;
    voiced[t] = S[best] / total >= voicedMin ? 1 : 0;
  }
  // 残差能量过小的帧判为无唱
  const sorted = Array.from(frameSum).sort((a, b) => a - b);
  const ref = sorted[Math.floor(sorted.length * 0.9)] || 0;
  for (let t = 0; t < T; t += 1) {
    if (frameSum[t] < ref * 1e-3) { voiced[t] = 0; f0[t] = 0; }
  }
  for (let t = 0; t < T; t += 1) if (!voiced[t]) f0[t] = 0;
  // 时间连续性：孤立的八度跳变（前后帧一致、当前帧跳变）改回前后帧的 f0
  const smooth = Float32Array.from(f0);
  for (let t = 1; t < T - 1; t += 1) {
    if (!(f0[t] > 0) || !(f0[t - 1] > 0) || !(f0[t + 1] > 0)) continue;
    const a = f0[t - 1];
    const b = f0[t + 1];
    if (Math.abs(1200 * Math.log2(a / b)) > 100) continue;
    const j1 = Math.abs(1200 * Math.log2(f0[t] / a));
    if (j1 > 700 && j1 < 1400) smooth[t] = (a + b) / 2;
  }
  for (let t = 0; t < T; t += 1) if (smooth[t] !== f0[t]) { f0[t] = smooth[t]; voiced[t] = 1; }
  return { f0, score, voiced };
}

/** 标记人声谐波覆盖的时频点（用于第二遍背景估计的排除）。 */
function markVocalBins(f0, T, K, binHz, topHz, sigmaBins) {
  const exclude = new Uint8Array(T * K);
  const topBin = Math.min(K - 1, Math.floor(topHz / binHz));
  for (let t = 0; t < T; t += 1) {
    if (!(f0[t] > 0)) continue;
    const f = f0[t];
    const off = t * K;
    for (let h = 1; h * f0[t] < topHz && h <= 40; h += 1) {
      const center = (h * f) / binHz;
      const sig = Math.sqrt(sigmaBins * sigmaBins + (h * f * 0.008) ** 2 / (binHz * binHz));
      const width = Math.ceil(3 * sig) + 1;
      const a = Math.max(0, Math.floor(center - width));
      const b = Math.min(topBin, Math.ceil(center + width));
      for (let k = a; k <= b; k += 1) exclude[off + k] = 1;
    }
  }
  return exclude;
}

/**
 * @param {Float32Array} mix 输入混合（单声道）
 * @param {number} sampleRate
 * @param {object} opts { frame, hop, freqWin, bgStep, bgHalfWin, sigmaBins, unvoicedGain, fmin, fmax, topHz }
 * @returns {{ok:boolean, signal?:Float32Array, f0?:Float32Array, f0HopSec?:number, stats?:object, code?:string, message?:string}}
 */
export function separate(mix, sampleRate, opts = {}) {
  if (!(mix instanceof Float32Array) || !mix.length) return { ok: false, code: 'SEPARATE_BAD_INPUT', message: '缺少波形' };
  if (!Number.isFinite(sampleRate) || sampleRate < 4000) return { ok: false, code: 'SEPARATE_BAD_INPUT', message: '采样率无效' };

  const frame = opts.frame ?? 2048;
  const hop = opts.hop ?? 512;
  const freqWin = opts.freqWin ?? 17;
  const bgStep = opts.bgStep ?? 4;
  const bgHalfWin = opts.bgHalfWin ?? 8;
  const sigmaBins = opts.sigmaBins ?? 1.5;
  const vibrato = opts.vibrato ?? 0.008;     // 谐波展宽系数（≈±14 音分），高次谐波按此加宽
  const unvoicedGain = opts.unvoicedGain ?? 0.3; // 清音帧的保留增益（辅音）
  const percGain = opts.percGain ?? 1;       // 冲击底噪扣除倍数（>1 更狠）
  const topHz = opts.topHz ?? 4200;
  const bgTrim = opts.bgTrim ?? 0.3;      // 背景平均时丢弃幅度最大的 30% 样本（人声谐波、鼓点）
  const voicedMin = opts.voicedMin ?? 0.25;
  const maskMode = opts.maskMode ?? 'full'; // full | nocomb | residual（后两者只用于诊断）

  const pad = frame;
  const padded = new Float32Array(mix.length + 2 * pad);
  padded.set(mix, pad);
  const st = stft(padded, { frame, hop });
  const T = st.frames.length;
  const half = frame / 2;
  const K = half + 1;
  const binHz = sampleRate / frame;

  // 复谱（平铺）与幅度
  const xr = new Float32Array(T * K);
  const xi = new Float32Array(T * K);
  for (let t = 0; t < T; t += 1) {
    const { re, im } = st.frames[t];
    const off = t * K;
    for (let k = 0; k < K; k += 1) { xr[off + k] = re[k]; xi[off + k] = im[k]; }
  }

  // 1) 第一遍相干稳态背景 → 残差 → f0
  const bg1 = steadyCoherent(xr, xi, T, K, { step: bgStep, halfWin: bgHalfWin, trimRatio: bgTrim });
  const res1 = coherentResidual(xr, xi, T, K, bg1);
  const track = trackF0(res1, T, K, binHz, { fmin: opts.fmin, fmax: opts.fmax, topHz, voicedMin });

  // 2) 第二遍：排除人声谐波后重估背景，再算残差与冲击底噪
  const exclude = markVocalBins(track.f0, T, K, binHz, topHz, sigmaBins);
  const bg2 = steadyCoherent(xr, xi, T, K, { step: bgStep, halfWin: bgHalfWin, exclude, trimRatio: bgTrim });
  const res2 = coherentResidual(xr, xi, T, K, bg2);
  const perc = freqMedian(res2, T, K, freqWin);

  // 3) 梳状权重（逐帧），再沿时间做 ±combSpread 帧的最大值膨胀——音节交界处 f0 会跳变，
  //    膨胀让相邻帧的梳齿互相覆盖，避免起音/收音那一两帧被错误的 f0 削掉。
  const comb = new Float32Array(T * K);
  for (let t = 0; t < T; t += 1) {
    const f0 = track.f0[t];
    if (!(f0 > 0)) continue;
    const off = t * K;
    const hMax = Math.min(40, Math.floor(topHz / f0));
    for (let h = 1; h <= hMax; h += 1) {
      const center = (h * f0) / binHz;
      const sig = Math.sqrt(sigmaBins * sigmaBins + (h * f0 * vibrato) ** 2 / (binHz * binHz));
      const a = Math.max(0, Math.floor(center - 4 * sig));
      const b = Math.min(half, Math.ceil(center + 4 * sig));
      for (let k = a; k <= b; k += 1) {
        const d = (k - center) / sig;
        const w = Math.exp(-0.5 * d * d);
        if (w > comb[off + k]) comb[off + k] = w;
      }
    }
  }
  const combSpread = opts.combSpread ?? 2;
  const spread = new Float32Array(T * K);
  for (let t = 0; t < T; t += 1) {
    const off = t * K;
    for (let k = 0; k <= half; k += 1) {
      let w = 0;
      for (let d = -combSpread; d <= combSpread; d += 1) {
        const j = t + d;
        if (j < 0 || j >= T) continue;
        const v = comb[j * K + k];
        if (v > w) w = v;
      }
      spread[off + k] = w;
    }
  }

  // 4) 掩码并输出（对残差 R 施加梳状维纳掩码）
  const outFrames = [];
  let kept = 0;
  let total = 0;
  for (let t = 0; t < T; t += 1) {
    const { re, im } = st.frames[t];
    const off = t * K;
    const reOut = new Float32Array(frame);
    const imOut = new Float32Array(frame);
    const voiced = track.f0[t] > 0;
    for (let k = 0; k <= half; k += 1) {
      const r = res2[off + k];
      const a = perc[off + k];
      let m = maskMode === 'residual' ? 1 : 1 - (percGain * a * a) / (r * r + EPS);
      if (m < 0) m = 0;
      if (maskMode === 'full') {
        const w = spread[off + k];
        m *= voiced ? w : Math.max(w, unvoicedGain);
      }
      // 残差 R = X − B：把 B 加回去再乘掩码，等价于对 X 施加等效复增益
      const p = re[k] * re[k] + im[k] * im[k];
      kept += m * m * r * r;
      total += r * r;
      // 相位取残差方向：R = X·(r/|X|)·e^{jφ} 近似——直接用 X 的相位并按 r 缩放
      const xmag = Math.sqrt(p) + EPS;
      const g = m * (r / xmag);
      reOut[k] = re[k] * g;
      imOut[k] = im[k] * g;
      if (k > 0 && k < half) { reOut[frame - k] = reOut[k]; imOut[frame - k] = -imOut[k]; }
    }
    outFrames.push({ re: reOut, im: imOut });
  }
  const y = istft({ frames: outFrames }, st);
  const signal = y.slice(pad, pad + mix.length);
  return {
    ok: true,
    signal,
    f0: track.f0,
    f0HopSec: hop / sampleRate,
    stats: {
      method: 'coherent-background+comb-wiener',
      frames: T,
      bins: K,
      voicedRatio: track.voiced.reduce((s, v) => s + v, 0) / T,
      keptRatio: kept / Math.max(EPS, total),
    },
  };
}
