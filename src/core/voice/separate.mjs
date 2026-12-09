// 职责：人声/伴奏分离——从"人声+结构化伴奏"混合里提取人声。
// 与 denoise.mjs 的分工：denoise 处理加性宽带噪声（噪声门）；这里处理结构化伴奏
// （稳态正弦铺底、和弦、鼓点），伴奏的"类型"可假设，但分离器只看到混合信号。
//
// 算法（第 4 轮，接口与判据按 GPT 审查修正）：
//   1) 相干稳态背景：对每个频点用相邻帧相位差估瞬时角频率 ω_k，解调
//      D_τ = X_τ·e^{−jω_k(τ−t_c)}，在 ≈1.5s 窗内丢弃幅度最大的 bgTrim 比例后取平均，
//      得到"多数时间都在"的复振幅 B_c(k)；背景 B(t,k) = B_c(k)·e^{jω_k(t−t_c)}。
//      残差 R = X − B 扣掉铺底与和弦——即使它与人声谐波重合，也只扣掉它自己那份。
//   2) 冲击底噪：|R| 沿频率的中值 P（鼓点与爆破音都会落进这一支，只用来定"底噪"）。
//   3) f0：在 |R| 上做谐波显著度。得分 = (Σ_h w_h·m(h·f))/(Σ_h w_h)·亮度，
//      再乘"未被解释的次谐波"惩罚 1 − Σ_m (S(f/m) − S(f))/S(f/m)，m∈{2,3,4,5}。
//   4) 伴奏证据：有声帧的"谐波带外能量占比"与"冲击底噪占比"取较大者（能量加权），
//      A = max(1 − 谐波带内占比, 0.6·ΣP²/Σ|X|²)。处理强度 s = smoothstep(0.24, 0.36, A)：
//      干净输入 A≈0.08~0.20 → s=0 → 直通，不动清音与辅音；结构化伴奏 A≥0.40 → s=1。
//      mode='conservative' 时 s 减半，mode='off' 时 s=0。
//   5) 掩码（每个时频点只有一个有效增益）：voiced 帧 g = W_comb·max(0, 1 − P²/|R|²)，
//      清音帧 g = max(W_comb, unvoicedGain)·同项；低置信帧再抬一个下限 floor。
//      输出谱 = (1−s)·X + s·R·g；轻处理分析副本 analysis = R（只扣稳态背景，供 f0 跟踪）。
//   6) 可选立体声：opts.side 给出侧声道 (L−R)/2 时，附加中置增益 |M|²/(|M|²+|S|²)。

import { istft, stft } from './dsp.js';

const EPS = 1e-12;

/** 原地插入排序。 */
function sortInPlace(buf, n) {
  for (let i = 1; i < n; i += 1) {
    const v = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j -= 1; }
    buf[j + 1] = v;
  }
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
      sortInPlace(buf, n);
      out[off + k] = buf[n >> 1];
    }
  }
  return out;
}

/**
 * 相干稳态背景估计。返回 { om, br, bi, coarse, step }：
 *   om = 相邻帧相位差（瞬时角频率），br/bi = 解调后复振幅的截尾平均。
 * exclude[t*K+k] 为 1 的点不参与统计。
 */
function steadyCoherent(xr, xi, T, K, { step, halfWin, exclude = null, trimRatio = 0.3 }) {
  const coarse = Math.ceil(T / step);
  const om = new Float32Array(coarse * K);
  const br = new Float32Array(coarse * K);
  const bi = new Float32Array(coarse * K);
  const span = 2 * halfWin + 1;
  const bufR = new Float64Array(span);
  const bufI = new Float64Array(span);
  const mags = new Float64Array(span);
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
      if (n < 3) continue;
      // 幅度最大的 trimRatio 比例的点（人声谐波、鼓点）不参与平均，只保留"多数时间都在"的稳态分量
      for (let i = 0; i < n; i += 1) mags[i] = Math.hypot(bufR[i], bufI[i]);
      const sorted = Float64Array.from(mags.subarray(0, n)).sort();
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
  return { om, br, bi, coarse, step };
}

/** 复数残差 R = X − B（|B| 不超过 |X|，避免过扣）。返回 { re, im, mag }。 */
function coherentResidual(xr, xi, T, K, bg) {
  const rr = new Float32Array(T * K);
  const ri = new Float32Array(T * K);
  const mag = new Float32Array(T * K);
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
      const a = xr[off + k] - brk;
      const b = xi[off + k] - bik;
      rr[off + k] = a;
      ri[off + k] = b;
      mag[off + k] = Math.hypot(a, b);
    }
  }
  return { re: rr, im: ri, mag };
}

/**
 * 谐波显著度 f0 跟踪（在残差幅度谱上）。
 * norm(c) = Σ_h w_h·m(h f)/Σ_h w_h（w_h=1/√h，h 取到 topHz）；惩罚项用次谐波候选 c−off_m
 * 的不加权谐波和 S 与本候选 S 之差衡量"未被解释的能量"。
 */
function trackF0(res, T, K, binHz, { fmin = 90, fmax = 800, stepCents = 10, topHz = 4200, highBandHz = 400, maxHarm = 32, voicedMin = 0.1, brightFloor = 0.5 } = {}) {
  const nCand = Math.floor((1200 * Math.log2(fmax / fmin)) / stepCents) + 1;
  const cands = new Float64Array(nCand);
  for (let c = 0; c < nCand; c += 1) cands[c] = fmin * 2 ** ((c * stepCents) / 1200);
  const offs = [2, 3, 4, 5].map((m) => Math.round((1200 * Math.log2(m)) / stepCents));
  const octave = Math.round(1200 / stepCents);
  const S = new Float64Array(nCand);
  const norm = new Float64Array(nCand);
  const f0 = new Float32Array(T);
  const score = new Float32Array(T);
  const voiced = new Uint8Array(T);
  const coverage = new Float32Array(T);
  const secondRatio = new Float32Array(T);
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
      norm[c] = wsum > 0 ? (s / wsum) * (brightFloor + (1 - brightFloor) * bright) : 0;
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
    coverage[t] = S[best] / total;
    voiced[t] = coverage[t] >= voicedMin ? 1 : 0;
    // 第二强的、且与最优候选不共用谐波的候选得分：干净人声只有一条谐波序列，这个比值很小
    let second = 0;
    for (let c = 0; c < nCand; c += 1) {
      const dc = Math.abs(c - best);
      if (dc < 30) continue;                       // ±3 半音内视为同一条
      if (dc % octave === 0 || (octave - (dc % octave)) < 30) continue; // 八度关系也视为同一条
      let pen = 0;
      for (const o of offs) {
        const sub = c - o;
        if (sub < 0) continue;
        if (S[sub] > EPS) pen += Math.max(0, S[sub] - S[c]) / S[sub];
      }
      const sc = norm[c] * Math.max(0, 1 - pen);
      if (sc > second) second = sc;
    }
    secondRatio[t] = bestScore > EPS ? second / bestScore : 0;
  }
  // 残差能量过小的帧判为无唱
  const sorted = Array.from(frameSum).sort((a, b) => a - b);
  const ref = sorted[Math.floor(sorted.length * 0.9)] || 0;
  for (let t = 0; t < T; t += 1) {
    if (frameSum[t] < ref * 1e-3) voiced[t] = 0;
    if (!voiced[t]) f0[t] = 0;
  }
  // 时间连续性：前后帧一致、当前帧却跳一个八度时，改回前后帧的 f0
  for (let t = 1; t < T - 1; t += 1) {
    if (!(f0[t] > 0) || !(f0[t - 1] > 0) || !(f0[t + 1] > 0)) continue;
    const a = f0[t - 1];
    const b = f0[t + 1];
    if (Math.abs(1200 * Math.log2(a / b)) > 100) continue;
    const j1 = Math.abs(1200 * Math.log2(f0[t] / a));
    if (j1 > 700 && j1 < 1400) f0[t] = (a + b) / 2;
  }
  return { f0, score, voiced, coverage, secondRatio };
}

const smoothstep = (a, b, x) => {
  const u = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return u * u * (3 - 2 * u);
};

/**
 * 人声分离。
 * @param {Float32Array} mix 输入混合（单声道）
 * @param {number} sampleRate
 * @param {object} opts
 *   mode: 'auto'（默认）| 'conservative'（处理强度减半）| 'off'（直通）
 *   side: Float32Array 侧声道 (L−R)/2，提供时附加中置增益
 *   frame/hop/freqWin/bgStep/bgHalfWin/bgTrim/sigmaBins/vibrato/unvoicedGain/percGain/
 *   combSpread/fmin（默认 125Hz：低于它的候选多为贝斯/铺底，不参与；低音人声请传 80~90）/fmax/
 *   topHz/voicedMin/accLo/accHi/percK/lowConfKeep/brightFloor/highBandHz
 * @returns {{ok:boolean, signal?:Float32Array, analysis?:Float32Array, confidence?:number,
 *   confidenceFrames?:Float32Array, vocalRms?:number, f0?:Float32Array, f0HopSec?:number,
 *   stats?:object, code?:string, message?:string}}
 */
export function separate(mix, sampleRate, opts = {}) {
  if (!(mix instanceof Float32Array) || !mix.length) return { ok: false, code: 'SEPARATE_BAD_INPUT', message: '缺少波形' };
  if (!Number.isFinite(sampleRate) || sampleRate < 4000) return { ok: false, code: 'SEPARATE_BAD_INPUT', message: '采样率无效' };

  const mode = opts.mode ?? 'auto';
  const frame = opts.frame ?? 2048;
  const hop = opts.hop ?? 512;
  const freqWin = opts.freqWin ?? 17;
  const bgStep = opts.bgStep ?? 4;
  const bgHalfWin = opts.bgHalfWin ?? 8;
  const bgTrim = opts.bgTrim ?? 0.3;
  const sigmaBins = opts.sigmaBins ?? 1.5;
  const vibrato = opts.vibrato ?? 0.008;
  const unvoicedGain = opts.unvoicedGain ?? 0.5;      // 紧邻有声帧的清音帧保留增益（辅音）
  const unvoicedFarGain = opts.unvoicedFarGain ?? 0.15; // 远离有声帧的清音帧保留增益（纯伴奏/停顿）
  const nearFrames = opts.nearFrames ?? 6;           // "紧邻"的帧数（≈140ms）
  const percGain = opts.percGain ?? 1;
  const combSpread = opts.combSpread ?? 2;
  const topHz = opts.topHz ?? 4200;
  const voicedMin = opts.voicedMin ?? 0.1;
  const accLo = opts.accLo ?? 0.24;
  const accHi = opts.accHi ?? 0.36;
  const percK = opts.percK ?? 1.2;         // 冲击底噪占比折算成伴奏证据的系数
  const lowConfKeep = opts.lowConfKeep ?? 0.25;

  const pad = frame;
  const padded = new Float32Array(mix.length + 2 * pad);
  padded.set(mix, pad);
  const st = stft(padded, { frame, hop });
  const T = st.frames.length;
  const half = frame / 2;
  const K = half + 1;
  const binHz = sampleRate / frame;

  const xr = new Float32Array(T * K);
  const xi = new Float32Array(T * K);
  const xpow = new Float32Array(T * K);
  for (let t = 0; t < T; t += 1) {
    const { re, im } = st.frames[t];
    const off = t * K;
    for (let k = 0; k < K; k += 1) {
      xr[off + k] = re[k];
      xi[off + k] = im[k];
      xpow[off + k] = re[k] * re[k] + im[k] * im[k];
    }
  }

  // 1) 相干稳态背景 → 残差
  const bg1 = steadyCoherent(xr, xi, T, K, { step: bgStep, halfWin: bgHalfWin, trimRatio: bgTrim });
  const res1 = coherentResidual(xr, xi, T, K, bg1);

  // 2) f0 跟踪（第一遍残差）
  let track = trackF0(res1.mag, T, K, binHz, { fmin: opts.fmin ?? 125, fmax: opts.fmax, topHz, voicedMin, brightFloor: opts.brightFloor, highBandHz: opts.highBandHz });

  // 3) 第二遍：排除人声谐波后重估背景，避免把人声自己扣掉
  const exclude = new Uint8Array(T * K);
  const topBin = Math.min(K - 1, Math.floor(topHz / binHz));
  for (let t = 0; t < T; t += 1) {
    if (!(track.f0[t] > 0)) continue;
    const f = track.f0[t];
    const off = t * K;
    for (let h = 1; h * f < topHz && h <= 40; h += 1) {
      const center = (h * f) / binHz;
      const sig = Math.sqrt(sigmaBins * sigmaBins + (h * f * vibrato) ** 2 / (binHz * binHz));
      const width = Math.ceil(3 * sig) + 1;
      const a = Math.max(0, Math.floor(center - width));
      const b = Math.min(topBin, Math.ceil(center + width));
      for (let k = a; k <= b; k += 1) exclude[off + k] = 1;
    }
  }
  const bg2 = steadyCoherent(xr, xi, T, K, { step: bgStep, halfWin: bgHalfWin, exclude, trimRatio: bgTrim });
  const res2 = coherentResidual(xr, xi, T, K, bg2);

  // 3b) 在"排除了人声谐波"的第二遍残差上重跑一次 f0：第一遍的 f0 会被同音伴奏带偏，
  //     排除之后残差更干净（伴奏被扣掉、人声谐波保留），八度错减少。
  track = trackF0(res2.mag, T, K, binHz, { fmin: opts.fmin ?? 125, fmax: opts.fmax, topHz, voicedMin, brightFloor: opts.brightFloor, highBandHz: opts.highBandHz });

  // 4) 冲击底噪（鼓点与爆破音都会落在这里，只当"底噪"用）
  const perc = freqMedian(res2.mag, T, K, freqWin);

  // 5) 梳状权重 + 沿时间膨胀（音节交界处 f0 跳变时，让相邻帧的梳齿互相覆盖）
  const comb = new Float32Array(T * K);
  for (let t = 0; t < T; t += 1) {
    const f = track.f0[t];
    if (!(f > 0)) continue;
    const off = t * K;
    const hMax = Math.min(40, Math.floor(topHz / f));
    for (let h = 1; h <= hMax; h += 1) {
      const center = (h * f) / binHz;
      const sig = Math.sqrt(sigmaBins * sigmaBins + (h * f * vibrato) ** 2 / (binHz * binHz));
      const a = Math.max(0, Math.floor(center - 4 * sig));
      const b = Math.min(half, Math.ceil(center + 4 * sig));
      for (let k = a; k <= b; k += 1) {
        const d = (k - center) / sig;
        const w = Math.exp(-0.5 * d * d);
        if (w > comb[off + k]) comb[off + k] = w;
      }
    }
  }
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

  // 6) 伴奏证据：谐波带外能量占比（按原始 |X|² 算），能量加权平均
  const frameEnergy = new Float64Array(T);
  const accFrame = new Float32Array(T);
  const confFrame = new Float32Array(T);
  let eAll = 0;
  let eTotal = 0;
  let accSum = 0;
  let secondSum = 0;
  let percSum = 0;
  for (let t = 0; t < T; t += 1) {
    const off = t * K;
    let e = 0;
    let inBand = 0;
    for (let k = 0; k <= half; k += 1) {
      const p = xpow[off + k];
      e += p;
      inBand += comb[off + k] * p;
      percSum += perc[off + k] * perc[off + k];
    }
    frameEnergy[t] = e;
    const cov = e > EPS ? inBand / e : 0;
    // 只在"有明确谐波序列"的帧上算带外占比：清音帧（辅音、停顿）本来就是带外能量，不算伴奏
    accFrame[t] = track.f0[t] > 0 ? 1 - cov : 0;
    // 置信度：谐波覆盖度越高越确信"这帧是人声且掩码对"
    confFrame[t] = track.f0[t] > 0 ? Math.min(1, cov / 0.6) : 0.2;
    if (track.f0[t] > 0) { eAll += e; accSum += e * accFrame[t]; secondSum += e * track.secondRatio[t]; }
    eTotal += e;
  }
  let bgSum = 0;
  for (let i = 0; i < bg2.br.length; i += 1) bgSum += bg2.br[i] * bg2.br[i] + bg2.bi[i] * bg2.bi[i];
  const coverageEvidence = eAll > EPS ? accSum / eAll : 1;
  const secondSalience = eAll > EPS ? secondSum / eAll : 0;
  const percussiveRatio = eTotal > EPS ? percSum / eTotal : 0;
  const backgroundRatio = eTotal > EPS ? bgSum / eTotal : 0;
  // 伴奏证据取"有声帧带外能量占比"与"冲击底噪占比"两者较大者：
  // 稳态谐波伴奏抬高前者，鼓点抬高后者；干净人声两项都低（合成元音 0.08、真实语音 0.20）。
  // percK=1.2：真实干净语音的冲击占比约 0.13（→0.155），鼓点重段约 0.28（→0.34）。
  const accompaniment = Math.max(coverageEvidence, percK * percussiveRatio);
  let strength = smoothstep(accLo, accHi, accompaniment);
  if (mode === 'conservative') strength *= 0.5;
  if (mode === 'off') strength = 0;

  // 清音帧分两类：紧邻有声帧的（擦音、爆破音、尾辅音）多保留，孤立清音（纯伴奏或停顿）少保留
  const near = new Uint8Array(T);
  for (let t = 0; t < T; t += 1) {
    for (let d = -nearFrames; d <= nearFrames; d += 1) {
      const j = t + d;
      if (j < 0 || j >= T) continue;
      if (track.f0[j] > 0) { near[t] = 1; break; }
    }
  }

  // 7) 掩码（每个时频点只有一个有效增益）并输出
  const outFrames = [];
  const anaFrames = [];
  let kept = 0;
  let total = 0;
  let vocalEnergy = 0;
  // 可选立体声：side = (L−R)/2 的功率谱，用来加中置增益 |M|²/(|M|²+|S|²)
  let spow = null;
  if (opts.side instanceof Float32Array && opts.side.length === mix.length) {
    const paddedSide = new Float32Array(mix.length + 2 * pad);
    paddedSide.set(opts.side, pad);
    const sst = stft(paddedSide, { frame, hop });
    spow = new Float32Array(T * K);
    for (let t = 0; t < Math.min(T, sst.frames.length); t += 1) {
      const { re, im } = sst.frames[t];
      for (let k = 0; k < K; k += 1) spow[t * K + k] = re[k] * re[k] + im[k] * im[k];
    }
  }
  for (let t = 0; t < T; t += 1) {
    const { re, im } = st.frames[t];
    const off = t * K;
    const reOut = new Float32Array(frame);
    const imOut = new Float32Array(frame);
    const reAna = new Float32Array(frame);
    const imAna = new Float32Array(frame);
    const voiced = track.f0[t] > 0;
    const floor = voiced ? lowConfKeep * (1 - confFrame[t]) : 0;
    const keepUnvoiced = near[t] ? unvoicedGain : unvoicedFarGain;
    for (let k = 0; k <= half; k += 1) {
      const r = res2.mag[off + k];
      const a = perc[off + k];
      let g = 1 - (percGain * a * a) / (r * r + EPS);
      if (g < 0) g = 0;
      const w = spread[off + k];
      const m = Math.max(voiced ? w : Math.max(w, keepUnvoiced), floor) * g;
      let gain = m;
      if (spow) {
        const mp = xpow[off + k];
        const sp = spow[off + k];
        if (mp + sp > EPS) gain *= mp / (mp + sp);
      }
      const rr = res2.re[off + k];
      const ri = res2.im[off + k];
      // 输出 = (1−s)·X + s·R·gain
      const or = (1 - strength) * re[k] + strength * rr * gain;
      const oi = (1 - strength) * im[k] + strength * ri * gain;
      reOut[k] = or;
      imOut[k] = oi;
      reAna[k] = rr;
      imAna[k] = ri;
      if (k > 0 && k < half) {
        reOut[frame - k] = or;
        imOut[frame - k] = -oi;
        reAna[frame - k] = rr;
        imAna[frame - k] = -ri;
      }
      kept += gain * gain * r * r;
      total += r * r;
      vocalEnergy += or * or + oi * oi;
    }
    outFrames.push({ re: reOut, im: imOut });
    anaFrames.push({ re: reAna, im: imAna });
  }
  const y = istft({ frames: outFrames }, st);
  const signal = y.slice(pad, pad + mix.length);
  const ya = istft({ frames: anaFrames }, st);
  const analysis = strength > 0 ? ya.slice(pad, pad + mix.length) : Float32Array.from(mix);
  let e2 = 0;
  for (let i = 0; i < signal.length; i += 1) e2 += signal[i] * signal[i];
  let confSum = 0;
  let confW = 0;
  for (let t = 0; t < T; t += 1) { confSum += confFrame[t] * frameEnergy[t]; confW += frameEnergy[t]; }
  return {
    ok: true,
    signal,
    analysis,
    confidence: confW > EPS ? confSum / confW : 0,
    confidenceFrames: confFrame,
    vocalRms: Math.sqrt(e2 / Math.max(1, signal.length)),
    f0: track.f0,
    f0HopSec: hop / sampleRate,
    // 第 t 帧的中心时刻 = t·hopSec − f0CenterOffsetSec（前端补了 frame/2 个零）
    f0CenterOffsetSec: frame / 2 / sampleRate,
    stats: {
      method: 'coherent-background+f0-comb-wiener',
      mode,
      strength,
      accompaniment,
      coverageEvidence,
      secondSalience,
      percussiveRatio,
      backgroundRatio,
      frames: T,
      bins: K,
      voicedRatio: track.voiced.reduce((s, v) => s + v, 0) / T,
      keptRatio: kept / Math.max(EPS, total),
      outputToResidualEnergy: vocalEnergy / Math.max(EPS, total),
    },
  };
}
