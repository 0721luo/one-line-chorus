// 职责：嘈杂环境的前端处理——单通道语音增强（MMSE 短时谱估计）。
//
// 流程（离线、非因果，整句输入一次性处理）：
//   1. STFT（Hann，帧长按采样率取 ~23ms 的 2 的幂，hop = 帧长/4，两侧补零避免边缘窗损失）
//   2. 噪声功率谱 λ：
//      a) 全局无偏初值 λ0 —— 按帧能量挑"噪声帧"（能量最低 10% 分位附近），取这些帧的功率谱均值
//      b) 语音存在概率 p 门控的递归平均，跟踪噪声的非平稳变化（限制在 λ0 的 ±12dB 内）
//   3. 先验 SNR ξ：判决引导（decision-directed），时间常数 ddTauSec
//   4. 增益 G：Ephraim-Malah MMSE-STSA（默认）/ LSA / Wiener，截到 [增益下限, 1]
//   5. 增益的时频中值平滑（去掉孤立峰/谷，抑制音乐噪声，且不抹语音边缘）
//   6. ISTFT（窗平方归一化）→ 裁回原长度
//
// 契约不变：denoise(x, sr, opts) → { ok, signal, stats }，输出长度 = 输入长度、零延迟。
// opts.mode = 'gate' 时退回旧版噪声门（供对比/回退用）。
// 设计与实测见 docs/算法日志-降噪.md。

import { stft, istft } from './dsp.js';

const EPS = 1e-12;
const EULER_GAMMA = 0.5772156649015329;

// ---------------------------------------------------------------- 特殊函数

/** 指数积分 E1(x) = ∫_x^∞ e^{-t}/t dt。x<1 用级数，x≥1 用 A&S 5.1.56 有理逼近（误差 <5e-5）。 */
export function expint1(x) {
  if (!(x > 0)) return Infinity;
  if (x < 1) {
    let term = 1, sum = 0;
    for (let k = 1; k < 80; k += 1) {
      term *= -x / k;          // (-x)^k / k!
      sum += term / k;
      if (Math.abs(term) < 1e-18 * (1 + Math.abs(sum))) break;
    }
    return -EULER_GAMMA - Math.log(x) - sum;
  }
  const x2 = x * x, x3 = x2 * x, x4 = x3 * x;
  const num = x4 + 8.5733287401 * x3 + 18.0590169730 * x2 + 8.6347608925 * x + 0.2677737343;
  const den = x4 + 9.5733223454 * x3 + 25.6329561486 * x2 + 21.0996530827 * x + 3.9584969228;
  return (Math.exp(-x) / x) * (num / den);
}

/** 第一类修正贝塞尔函数 I0（幂级数）。 */
export function besselI0(x) {
  const h = (x * x) / 4;
  let term = 1, sum = 1;
  for (let k = 1; k < 400; k += 1) {
    term *= h / (k * k);
    sum += term;
    if (term < 1e-17 * sum) break;
  }
  return sum;
}

/** 第一类修正贝塞尔函数 I1（幂级数）。 */
export function besselI1(x) {
  const h = (x * x) / 4;
  let term = x / 2, sum = term;
  for (let k = 1; k < 400; k += 1) {
    term *= h / (k * (k + 1));
    sum += term;
    if (Math.abs(term) < 1e-17 * Math.abs(sum)) break;
  }
  return sum;
}

/** 指数缩放的 I0：e^{-x}·I0(x)。x≤30 用级数，x>30 用渐近展开（避免中间量溢出）。 */
export function besselI0e(x) {
  if (x <= 30) return Math.exp(-x) * besselI0(x);
  const inv = 1 / (8 * x);
  return (1 / Math.sqrt(2 * Math.PI * x)) * (1 + inv + (9 / 2) * inv * inv + (225 / 6) * inv * inv * inv);
}

/** 指数缩放的 I1：e^{-x}·I1(x)。 */
export function besselI1e(x) {
  if (x <= 30) return Math.exp(-x) * besselI1(x);
  const inv = 1 / (8 * x);
  return (1 / Math.sqrt(2 * Math.PI * x)) * (1 - 3 * inv - (15 / 2) * inv * inv - (315 / 6) * inv * inv * inv);
}

// ---------------------------------------------------------------- 增益函数

/**
 * Ephraim-Malah MMSE-STSA 增益（1984）。
 *   ν = γξ/(1+ξ)
 *   G = (√π/2)·(√ν/γ)·e^{-ν/2}·[(1+ν)I0(ν/2) + ν·I1(ν/2)]
 * 用 γ = ν(1+ξ)/ξ 消元后改写成数值稳定的形式（避免 ν 很大时中间量溢出/截断）：
 *   G = (√π/2)·(ξ/(1+ξ))·[(1+ν)·i0e(ν/2) + ν·i1e(ν/2)] / √ν
 * 其中 i0e/i1e 是指数缩放贝塞尔函数。ν→∞ 时 G → ξ/(1+ξ) ≈ 1。
 * 注意：早期版本把 ν 截断到 60，会让高 SNR 频点的增益塌到 ~0.003（干净语音被毁），
 *      这就是"纯噪声被放大/干净语音不直通"的根因之一。
 */
export function gainMmseStsa(xi, gamma) {
  if (!(gamma > 1e-12)) return 0;
  const nu = (gamma * xi) / (1 + xi);
  if (!(nu > 1e-30)) return 0;
  const g = (Math.sqrt(Math.PI) / 2) * (xi / (1 + xi))
    * ((1 + nu) * besselI0e(nu / 2) + nu * besselI1e(nu / 2)) / Math.sqrt(nu);
  return g;
}

/** 维纳增益：G = ξ/(1+ξ)。只依赖先验 SNR（判决引导后已经很平滑），残余噪声最"像噪声"。 */
export function gainWiener(xi) {
  return xi / (1 + xi);
}

/**
 * 直通（bypass）判定：干净输入不该被误伤。
 * 用全局"噪声/语音"功率比 nsrDb 决定处理强度 β：
 *   β = clamp((nsrDb − bypassLoDb) / (bypassHiDb − bypassLoDb), 0, 1)
 *   nsrDb ≤ bypassLoDb（很干净）→ β=0 → 增益全 1（直通）；
 *   nsrDb ≥ bypassHiDb（有噪声）→ β=1 → 全量处理；中间线性过渡。
 * 最终增益 G' = 1 − β·(1 − G)。
 */
export function bypassFactor(P, lam0, T, K, o) {
  let lamTotal = 0;
  for (let k = 0; k < K; k += 1) lamTotal += lam0[k];
  const E = new Float64Array(T);
  for (let t = 0; t < T; t += 1) {
    let s = 0;
    const off = t * K;
    for (let k = 0; k < K; k += 1) s += P[off + k];
    E[t] = s;
  }
  const sorted = Array.from(E).sort((a, b) => b - a);
  const take = Math.max(1, Math.floor(T * 0.6));
  let speech = 0;
  for (let i = 0; i < take; i += 1) speech += sorted[i];
  speech /= take;
  const nsrDb = 10 * Math.log10(Math.max(1e-30, lamTotal) / Math.max(1e-30, speech));
  const span = o.bypassHiDb - o.bypassLoDb;
  const beta = span > 0 ? Math.min(1, Math.max(0, (nsrDb - o.bypassLoDb) / span)) : (nsrDb >= o.bypassHiDb ? 1 : 0);
  return { beta, nsrDb };
}

/**
 * 逐帧语音存在概率（0..1）：帧功率相对噪声底的超出量，映射到 [presenceLoDb, presenceHiDb]。
 * 供下游"低置信度时减弱处理"（例如 y = presence·denoised + (1−presence)·original）。
 */
export function framePresence(P, lam0, T, K, o) {
  let lamTotal = 0;
  for (let k = 0; k < K; k += 1) lamTotal += lam0[k];
  const out = new Float32Array(T);
  const span = o.presenceHiDb - o.presenceLoDb;
  for (let t = 0; t < T; t += 1) {
    let s = 0;
    const off = t * K;
    for (let k = 0; k < K; k += 1) s += P[off + k];
    const d = 10 * Math.log10(Math.max(1e-30, s) / Math.max(1e-30, lamTotal));
    out[t] = span > 0 ? Math.min(1, Math.max(0, (d - o.presenceLoDb) / span)) : (d >= o.presenceHiDb ? 1 : 0);
  }
  return out;
}

/**
 * 把 denoise() 返回的 presence（按 STFT 帧）映射到原信号的采样点。
 * STFT 是在两侧各补 frame 个零的信号上做的，所以第 t 帧的中心落在原信号的第 t*hop − frame/2 个采样。
 * 供下游"低置信度时减弱处理"：y = presence·denoised + (1−presence)·original（逐采样线性插值）。
 */
export function presenceAtSample(presence, stats, sampleIndex) {
  const pos = (sampleIndex + stats.frame / 2) / stats.hop;
  const t0 = Math.floor(pos);
  const fr = pos - t0;
  const get = (t) => (t < 0 ? presence[0] ?? 0 : t >= presence.length ? presence[presence.length - 1] ?? 0 : presence[t]);
  return get(t0) * (1 - fr) + get(t0 + 1) * fr;
}
/** Ephraim-Malah 对数谱幅度（LSA，1985）增益：G = ξ/(1+ξ)·exp(0.5·E1(ν))。 */
export function gainLsa(xi, gamma) {
  const nu = (gamma * xi) / (1 + xi);
  if (!(nu > 0)) return xi / (1 + xi);
  return (xi / (1 + xi)) * Math.exp(0.5 * expint1(Math.max(1e-12, nu)));
}

// ---------------------------------------------------------------- 主流程

/** 默认参数（外置，方便调参与复现）。 */
export const DENOISE_DEFAULTS = {
  mode: 'full',        // 'full'（默认，完整处理）| 'analysis'（保守，只用于 f0 等参数估计）| 'gate'（旧版噪声门）
  frame: 512,          // 23.2ms @22050（未显式指定时按采样率取 ~23ms 的 2 的幂）
  hop: 128,            // 5.8ms，75% 重叠
  estimator: 'stsa',   // 'stsa' | 'lsa' | 'wiener'
  // —— 噪声估计
  noiseQuantile: 0.1,  // 噪声帧 = 能量最低的 10% 分位附近
  noiseFrameFactor: 1.5, // 帧能量 ≤ 1.5×该分位 视为噪声帧
  noiseQuantileMs: 0.05, // 最小统计交叉校验：每频点平滑功率的时间 5% 分位
  biasQ: 2.0,          // 上述分位的偏差补偿（纯噪声标定：白噪 2.11、粉噪 2.92；取 2.0 略偏保守=少压一点）
  alphaS: 0.7,         // SPP 判决用的功率谱时间平滑
  freqSmooth: 1,       // SPP 判决用的频率平滑半径（bin）
  sppDelta: 4,         // 语音存在判决阈值 δ（倍）
  alphaP: 0.2,         // 语音存在概率的平滑
  alphaD: 0.9,         // 噪声递归平均系数
  lamClampDb: 12,      // 噪声自适应范围（相对 λ0 的 ±dB）
  // —— 直通判定（干净输入不误伤）
  bypassLoDb: -35,     // 全局 噪声/语音 ≤ −35dB → 完全直通
  bypassHiDb: -12,     // 全局 噪声/语音 ≥ −12dB → 全量处理
  presenceLoDb: 3,     // 帧功率超噪声底 3dB → 语音存在概率 0
  presenceHiDb: 12,    // 帧功率超噪声底 12dB → 语音存在概率 1
  // —— 增益
  ddTauSec: 0.04,      // 判决引导的时间常数
  xiMax: 100,          // 先验 SNR 上限（防单点噪声尖峰）
  gainFloorDb: -10,    // 增益下限（抬高下限 = 残余噪声更像噪声、音乐噪声更少，代价是 SI-SDR 略降）
  gainSmoothFrames: 2, // 增益沿时间的平滑半径（帧）
  gainSmoothBins: 2,   // 增益沿频率的平滑半径（bin）
  gainSmoothMode: 'median', // 'median' | 'mean'
  // 擦音保护：擦音/送气是 2–8kHz 的宽带噪声状成分，MMSE 增益会把它们当噪声压掉。
  fricativeProtect: false, // 实测会让擦音窗与整段都变差（低信噪比下噪声本身高频占比高，检测器误触发），默认关闭
  fricativeLoHz: 2000,
  fricativeHiHz: 8000,
  fricativeRatio: 0.29,   // 2–8kHz 占 0.3–10kHz 能量的比例阈值
  fricativeSnrFactor: 1.5, // 帧能量需高于噪声底这么多倍
  fricativeFloorDb: -3,   // 擦音帧在 2–8kHz 的增益下限
  // 分频带下限（无条件生效）：2–8kHz 用更保守的下限，保住擦音/送气。
  // 取值由实测权衡决定：−10dB（等于全局下限）会毁掉擦音，−3dB 残余噪声明显变多。
  hfFloorDb: -10,
  // —— analysis 模式的保守覆盖
  analysisFloorDb: -4,     // analysis 副本的增益下限（只轻压噪声，保住谐波结构供 f0）
  analysisDdTauSec: 0.08,  // analysis 副本的判决引导时间常数（更平滑）
  unityGain: false,    // 调试：强制增益全 1（identity 测试用）
};

/**
 * 补零 → STFT →（可选增益）→ ISTFT → 裁回原长度的往返封装。
 * 供 identity 测试复用（增益全 1 时必须 ≈ 原信号）。
 */
export function stftRoundTrip(x, { frame = 512, hop = 128, gainFn = null } = {}) {
  const pad = frame;
  const xp = new Float32Array(x.length + 2 * pad);
  xp.set(x, pad);
  const st = stft(xp, { frame, hop });
  const T = st.frames.length, K = frame / 2 + 1;
  if (gainFn) {
    for (let t = 0; t < T; t += 1) {
      const { re, im } = st.frames[t];
      for (let k = 0; k < K; k += 1) {
        const g = gainFn(t, k);
        re[k] *= g; im[k] *= g;
        if (k > 0 && k < K - 1) { const m = frame - k; re[m] *= g; im[m] *= g; }
      }
    }
  }
  const y = istft(st, { frame, hop, window: st.window });
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i += 1) out[i] = y[pad + i] ?? 0;
  return { out, T, K, st };
}

/** 计算功率谱 P[t*K+k]（导出供诊断脚本核对噪声估计）。 */
export function powerSpectrum(st, K) {
  const T = st.frames.length;
  const P = new Float64Array(T * K);
  for (let t = 0; t < T; t += 1) {
    const { re, im } = st.frames[t];
    const off = t * K;
    for (let k = 0; k < K; k += 1) P[off + k] = re[k] * re[k] + im[k] * im[k];
  }
  return P;
}

/**
 * 噪声功率谱估计（离线）。
 *
 * 第一步（全局、无偏）：按帧能量挑出"噪声帧"（能量最低的 noiseQuantile 分位附近的帧），
 *   λ_frames[k] = 这些帧的功率谱均值。均值对噪声 PSD 是无偏的（不像分位数/最小值那样要补偿偏差）。
 * 第二步（交叉校验）：λ_q[k] = biasQ × 每频点平滑功率谱的时间低分位（noiseQuantileMs）。
 *   这是最小统计法的分位变体：分位数的偏差几乎不随句长变化（最小值会），而且在
 *   "整段几乎没有停顿"的输入上不会被语音抬高（帧能量法在这类输入上会把语音当噪声）。
 *   取 λ0 = min(λ_frames, λ_q)：有停顿的输入两者一致；无停顿的输入由 λ_q 兜住。
 * 第三步（自适应）：语音存在概率 p 门控的递归平均，跟踪噪声的非平稳变化：
 *   S[t][k] = αs·S[t−1][k] + (1−αs)·P[t][k]（再做 freqSmooth 半径的频率平滑）
 *   speech[t][k] = S[t][k] > δ·λ0[k]
 *   p[t][k] = αp·p[t−1][k] + (1−αp)·speech[t][k]
 *   λ[t][k] = clamp( αd·λ[t−1][k] + (1−αd)(1−p[t][k])·P[t][k],  λ0/ρ, λ0·ρ )
 *   （ρ = 10^(lamClampDb/20)，把自适应限制在 ±lamClampDb 内，避免语音把 λ 拖高后回不来）
 *
 * 历史：早期版本用"平滑功率谱的滑动最小"（MCRA 最小统计）做主估计——平滑滞后 ~70ms，
 * 暂停段里 S 衰减不到背景电平，干净语音的 λ 被抬高 45dB → 干净语音被毁（D1=3.6dB）。
 */
export function estimateNoise(P, T, K, sampleRate, hop, o) {
  // ---- 1) 帧能量与噪声帧集合
  const E = new Float64Array(T);
  for (let t = 0; t < T; t += 1) {
    const off = t * K;
    let s = 0;
    for (let k = 0; k < K; k += 1) s += P[off + k];
    E[t] = s;
  }
  const order = Array.from({ length: T }, (_, i) => i).sort((a, b) => E[a] - E[b]);
  const qIdx = Math.min(T - 1, Math.max(0, Math.floor(T * o.noiseQuantile)));
  const thr = E[order[qIdx]] * o.noiseFrameFactor;
  const pick = [];
  for (const t of order) { if (E[t] <= thr) pick.push(t); if (pick.length >= Math.max(4, Math.ceil(T * 0.5))) break; }
  if (pick.length < 4) for (let i = 0; i < Math.min(4, T); i += 1) if (!pick.includes(order[i])) pick.push(order[i]);
  const lamFrames = new Float64Array(K);
  for (const t of pick) {
    const off = t * K;
    for (let k = 0; k < K; k += 1) lamFrames[k] += P[off + k];
  }
  for (let k = 0; k < K; k += 1) lamFrames[k] = Math.max(EPS, lamFrames[k] / pick.length);

  // ---- 2) 平滑功率谱（时间 αs + 频率 freqSmooth），全矩阵
  const Sf = new Float64Array(T * K);
  {
    const S = new Float64Array(K);
    const r = Math.max(0, o.freqSmooth | 0);
    for (let t = 0; t < T; t += 1) {
      const off = t * K;
      for (let k = 0; k < K; k += 1) S[k] = t === 0 ? P[off + k] : o.alphaS * S[k] + (1 - o.alphaS) * P[off + k];
      if (r === 0) { for (let k = 0; k < K; k += 1) Sf[off + k] = S[k]; }
      else {
        for (let k = 0; k < K; k += 1) {
          let s = 0, c = 0;
          for (let d = -r; d <= r; d += 1) { const kk = k + d; if (kk >= 0 && kk < K) { s += S[kk]; c += 1; } }
          Sf[off + k] = s / c;
        }
      }
    }
  }
  // 每频点的时间低分位（最小统计法的分位变体）
  const lamQ = new Float64Array(K);
  {
    const col = new Float64Array(T);
    const qi = Math.min(T - 1, Math.max(0, Math.floor(T * o.noiseQuantileMs)));
    for (let k = 0; k < K; k += 1) {
      for (let t = 0; t < T; t += 1) col[t] = Sf[t * K + k];
      col.sort();
      lamQ[k] = Math.max(EPS, o.biasQ * col[qi]);
    }
  }
  const lam0 = new Float64Array(K);
  for (let k = 0; k < K; k += 1) lam0[k] = Math.max(EPS, Math.min(lamFrames[k], lamQ[k]));

  // ---- 3) SPP 门控递归自适应
  const lam = new Float64Array(T * K);
  const spp = new Float64Array(T * K);
  const lamPrev = Float64Array.from(lam0);
  const pPrev = new Float64Array(K);
  const rho = 10 ** (o.lamClampDb / 20);
  for (let t = 0; t < T; t += 1) {
    const off = t * K;
    for (let k = 0; k < K; k += 1) {
      const speech = Sf[off + k] > o.sppDelta * lam0[k] ? 1 : 0;
      const p = o.alphaP * pPrev[k] + (1 - o.alphaP) * speech;
      let v = o.alphaD * lamPrev[k] + (1 - o.alphaD) * (1 - p) * P[off + k];
      const lo = lam0[k] / rho, hi = lam0[k] * rho;
      if (v < lo) v = lo; else if (v > hi) v = hi;
      lam[off + k] = v;
      spp[off + k] = p;
      lamPrev[k] = v;
      pPrev[k] = p;
    }
  }
  return { lam, spp, lam0, lamFrames, lamQ, noiseFrames: pick.length };
}

/** 增益矩阵 G[t*K+k]。 */
export function computeGains(P, lam, T, K, sampleRate, hop, o) {
  const G = new Float64Array(T * K);
  const alphaDD = Math.exp(-hop / (o.ddTauSec * sampleRate));
  const floor = 10 ** (o.gainFloorDb / 20);
  const gainFn = o.estimator === 'lsa' ? gainLsa : o.estimator === 'wiener' ? gainWiener : gainMmseStsa;
  const gPrev = new Float64Array(K);
  const xiPrev = new Float64Array(K);

  // 擦音保护：擦音/送气是 2–8kHz 的宽带噪声状成分，MMSE 增益会把它们当噪声压掉
  // （实测 −5dB 白噪下擦音窗局部 SI-SDR 均值 −7.42dB、最差 −48.58dB）。
  // 判据：帧内 2–8kHz 能量占比高，且帧能量明显高于噪声底。
  // 措施：在擦音帧里把 2–8kHz 的增益下限抬到 fricativeFloorDb，保留可懂度。
  const binHz = sampleRate / (2 * (K - 1));
  const kLo = Math.max(1, Math.round(o.fricativeLoHz / binHz));
  const kHi = Math.min(K - 1, Math.round(o.fricativeHiHz / binHz));
  const kAllLo = Math.max(1, Math.round(300 / binHz));
  const kAllHi = Math.min(K - 1, Math.round(10000 / binHz));
  const fricFloor = 10 ** (o.fricativeFloorDb / 20);
  // 分频带下限：2–8kHz（擦音/送气所在频段）用更保守的下限。
  // 靠谱形检测擦音在低信噪比下不可靠——噪声本身的高频占比就高，检测器会误触发并保住噪声，
  // 所以改为**无条件**的分频带下限，用"残余噪声多一点"换"可懂度不掉"。
  const bandFloor = 10 ** (o.hfFloorDb / 20);
  const fricMask = new Uint8Array(T);

  for (let t = 0; t < T; t += 1) {
    const off = t * K;
    if (o.fricativeProtect) {
      let hf = 0, all = 0, frameP = 0, noiseP = 0;
      for (let k = kAllLo; k <= kAllHi; k += 1) {
        const p = P[off + k];
        all += p;
        if (k >= kLo && k <= kHi) hf += p;
      }
      for (let k = 0; k < K; k += 1) { frameP += P[off + k]; noiseP += Math.max(EPS, lam[off + k]); }
      const ratio = all > 0 ? hf / all : 0;
      const aboveNoise = frameP > o.fricativeSnrFactor * noiseP;
      if (ratio >= o.fricativeRatio && aboveNoise) fricMask[t] = 1;
    }
  }

  for (let t = 0; t < T; t += 1) {
    const off = t * K;
    const protect = fricMask[t] === 1;
    for (let k = 0; k < K; k += 1) {
      const p = P[off + k], l = Math.max(EPS, lam[off + k]);
      const gamma = p / l;
      let xi;
      if (t === 0) xi = Math.max(gamma - 1, 0);
      else {
        const inst = Math.max(gamma - 1, 0);
        xi = alphaDD * gPrev[k] * gPrev[k] * (P[off - K + k] / Math.max(EPS, lam[off - K + k]))
          + (1 - alphaDD) * inst;
      }
      if (xi > o.xiMax) xi = o.xiMax;
      if (xi < 1e-8) xi = 1e-8;
      let g = gainFn(xi, gamma);
      if (!(g >= 0)) g = 0;
      if (g > 1) g = 1;
      if (g < floor) g = floor;
      if (k >= kLo && k <= kHi && g < bandFloor) g = bandFloor;
      if (protect && k >= kLo && k <= kHi && g < fricFloor) g = fricFloor;
      G[off + k] = g;
      gPrev[k] = g;
      xiPrev[k] = xi;
    }
  }
  // 时频平滑：'median' 为中值（去孤立峰/谷，不抹边缘），'mean' 为对数域均值（会抹边缘）
  const rt = Math.max(0, o.gainSmoothFrames | 0);
  const rf = Math.max(0, o.gainSmoothBins | 0);
  if (rt > 0 || rf > 0) {
    const tmp = new Float64Array(G.length);
    if (o.gainSmoothMode === 'median') {
      const buf = new Float64Array((2 * rt + 1) * (2 * rf + 1));
      for (let t = 0; t < T; t += 1) {
        const off = t * K;
        for (let k = 0; k < K; k += 1) {
          let n = 0;
          for (let d = -rt; d <= rt; d += 1) {
            const tt = t + d;
            if (tt < 0 || tt >= T) continue;
            for (let e = -rf; e <= rf; e += 1) {
              const kk = k + e;
              if (kk < 0 || kk >= K) continue;
              buf[n] = G[tt * K + kk];
              n += 1;
            }
          }
          const sub = buf.subarray(0, n).sort();
          tmp[off + k] = sub[n >> 1];
        }
      }
    } else {
      for (let t = 0; t < T; t += 1) {
        const off = t * K;
        for (let k = 0; k < K; k += 1) {
          let s = 0, c = 0;
          for (let d = -rt; d <= rt; d += 1) {
            const tt = t + d;
            if (tt < 0 || tt >= T) continue;
            for (let e = -rf; e <= rf; e += 1) {
              const kk = k + e;
              if (kk < 0 || kk >= K) continue;
              s += Math.log(G[tt * K + kk] + 1e-9);
              c += 1;
            }
          }
          tmp[off + k] = Math.exp(s / c);
        }
      }
    }
    G.set(tmp);
  }
  return G;
}

/** 旧版噪声门（保留供回退与对比）。 */
export function noiseGate(x, sampleRate, opts = {}) {
  const frameSec = opts.frameSec ?? 0.02;
  const floorDb = opts.floorDb ?? -24;
  const threshDb = opts.threshDb ?? 10;
  const smoothSec = opts.smoothSec ?? 0.05;
  const N = Math.max(1, Math.round(frameSec * sampleRate));
  const frames = Math.ceil(x.length / N);
  const rms = new Float32Array(frames);
  for (let t = 0; t < frames; t += 1) {
    let e = 0;
    const a = t * N, b = Math.min(x.length, a + N);
    for (let i = a; i < b; i += 1) e += x[i] * x[i];
    rms[t] = Math.sqrt(e / Math.max(1, b - a));
  }
  const sorted = Array.from(rms).sort((p, q) => p - q);
  const noise = Math.max(1e-6, sorted[Math.floor(frames * 0.1)]);
  const thresh = noise * 10 ** (threshDb / 20);
  const floorGain = 10 ** (floorDb / 20);
  const gain = new Float32Array(frames).fill(1);
  for (let t = 0; t < frames; t += 1) gain[t] = rms[t] >= thresh ? 1 : floorGain;
  const k = Math.max(1, Math.round(smoothSec / frameSec));
  const smooth = new Float32Array(frames);
  for (let t = 0; t < frames; t += 1) {
    let s = 0, c = 0;
    for (let d = -k; d <= k; d += 1) {
      const i = t + d;
      if (i >= 0 && i < frames) { s += gain[i]; c += 1; }
    }
    smooth[t] = s / c;
  }
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i += 1) {
    const t = Math.floor(i / N);
    const t0 = Math.min(frames - 1, t), t1 = Math.min(frames - 1, t + 1);
    const fr = (i - t * N) / N;
    y[i] = x[i] * (smooth[t0] * (1 - fr) + smooth[t1] * fr);
  }
  return { ok: true, signal: y, stats: { mode: 'gate', noiseRms: noise, threshold: thresh, attenuationDb: floorDb } };
}

/**
 * @param {Float32Array} x
 * @param {number} sampleRate
 * @param {object} opts 见 DENOISE_DEFAULTS
 * @returns {{ok:boolean, signal?:Float32Array, presence?:Float32Array, stats?:object, code?:string, message?:string}}
 */
export function denoise(x, sampleRate, opts = {}) {
  if (!(x instanceof Float32Array) || !x.length) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '缺少波形' };
  if (!Number.isFinite(sampleRate) || sampleRate < 2400) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '采样率无效' };
  const o = { ...DENOISE_DEFAULTS, ...opts };
  if (o.mode === 'gate') return noiseGate(x, sampleRate, opts);
  if (o.mode === 'analysis') {
    // 保守副本：只轻压噪声，保住谐波结构供 f0/起音等参数估计；绝不可混回成品音频
    o.gainFloorDb = Math.max(o.gainFloorDb, o.analysisFloorDb);
    o.ddTauSec = Math.max(o.ddTauSec, o.analysisDdTauSec);
  }

  // 帧长按采样率取 ~23ms 的 2 的幂（FFT 是基 2），除非显式指定
  let frame = o.frame;
  if (!opts.frame) {
    frame = 256;
    while (frame < 0.0232 * sampleRate) frame <<= 1;
  }
  const hop = opts.hop ?? Math.max(1, frame >> 2);
  o.frame = frame; o.hop = hop;
  const pad = frame;
  const xp = new Float32Array(x.length + 2 * pad);
  xp.set(x, pad);
  const st = stft(xp, { frame, hop });
  const T = st.frames.length, K = frame / 2 + 1;
  const P = powerSpectrum(st, K);
  const { lam, lam0, noiseFrames } = estimateNoise(P, T, K, sampleRate, hop, o);
  const G = o.unityGain ? new Float64Array(T * K).fill(1) : computeGains(P, lam, T, K, sampleRate, hop, o);

  // 直通判定：干净输入不该被误伤（β=0 → 增益全 1）
  const { beta, nsrDb } = o.unityGain ? { beta: 1, nsrDb: NaN } : bypassFactor(P, lam0, T, K, o);
  if (beta < 1) {
    for (let i = 0; i < G.length; i += 1) G[i] = 1 - beta * (1 - G[i]);
  }
  const presence = framePresence(P, lam0, T, K, o);

  for (let t = 0; t < T; t += 1) {
    const { re, im } = st.frames[t];
    const off = t * K;
    for (let k = 0; k < K; k += 1) {
      const g = G[off + k];
      re[k] *= g; im[k] *= g;
      if (k > 0 && k < K - 1) { const m = frame - k; re[m] *= g; im[m] *= g; }
    }
  }
  const yFull = istft(st, { frame, hop, window: st.window });
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i += 1) y[i] = yFull[pad + i] ?? 0;

  // 统计：增益均值、噪声底（帧能量）
  let gSum = 0;
  for (let i = 0; i < G.length; i += 1) gSum += G[i];
  let nSum = 0;
  for (let i = 0; i < lam.length; i += 1) nSum += lam[i];
  const stat = {
    mode: o.mode,
    estimator: o.estimator,
    frame,
    hop,
    frames: T,
    bins: K,
    noiseFrames,
    meanGain: gSum / G.length,
    meanNoisePower: nSum / lam.length,
    gainFloorDb: o.gainFloorDb,
    globalNsrDb: nsrDb,
    bypass: beta,
    presenceHopSec: hop / sampleRate,
  };
  return { ok: true, signal: y, presence, stats: stat };
}
