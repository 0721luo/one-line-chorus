// 职责：保音色变调——峰值锁定相位声码器 + 倒谱包络重施加。
//
// 目标：**只改音高，尽量不动音色**。做法分三步（参考 audiojs/shift 的 shift-formant 思路）：
//   1. 逐帧用倒谱提升提取平滑谱包络（声道传递函数，与谐波结构分离）；
//   2. 峰值锁定的相位声码器把谐波搬移到 k·ratio，峰值相位按移调后的瞬时频率推进，
//      这样各分音之间保持相干，音色不会被"打散"成相位噪声；
//   3. 搬移把包络一起带走了，于是除以搬移后的包络、乘回原包络，把共振峰按绝对频率锁回原位；
//      最后按帧能量归一化，保证改包络形状不改变响度。
//
// 与项目原有 vocoder2（源-滤波重合成）的区别：vocoder2 是从波形重新合成一条新激励，
// 音色取决于包络估计精度；这里是在原相位轨迹上直接搬移，相位连续性好得多，
// 代价是瞬态（爆破音）会被抹平——所以调用方仍应把清音段原样拷贝。

import { fft } from './dsp.js';

const PI2 = Math.PI * 2;

function wrapPhase(p) {
  let v = p;
  while (v > Math.PI) v -= PI2;
  while (v < -Math.PI) v += PI2;
  return v;
}

/**
 * 单帧倒谱包络（线性幅度域）。
 * @param {Float64Array} logMag 长度 N（实偶对称的对数幅度谱）
 * @param {number} N
 * @param {number} lift 提升阶数（低 quefrency 保留的系数个数）
 * @returns {Float64Array} 长度 N/2+1
 */
function frameEnvelope(logMag, N, lift) {
  const half = N >> 1;
  const cr = new Float64Array(N), ci = new Float64Array(N);
  for (let k = 0; k <= half; k += 1) {
    cr[k] = logMag[k];
    if (k > 0 && k < half) cr[N - k] = logMag[k];
  }
  fft(cr, ci, true); // 实倒谱
  const lr = new Float64Array(N), li = new Float64Array(N);
  lr[0] = cr[0];
  const c = Math.min(lift, half - 1);
  for (let n = 1; n < c; n += 1) { lr[n] = cr[n]; lr[N - n] = cr[N - n]; }
  fft(lr, li, false);
  const env = new Float64Array(half + 1);
  for (let k = 0; k <= half; k += 1) env[k] = Math.exp(Math.max(-30, Math.min(30, lr[k])));
  return env;
}

/** 谱峰检测：返回局部极大值的 bin 列表（不含 0 与 Nyquist）。 */
function findPeaks(mag, half) {
  const peaks = [];
  for (let k = 1; k < half; k += 1) {
    if (mag[k] > mag[k - 1] && mag[k] >= mag[k + 1] && mag[k] > 1e-9) peaks.push(k);
  }
  if (!peaks.length) {
    // 全零或单调谱：退化成长度 1 的"峰"，保证后续流程不崩
    let best = 1, bestV = -1;
    for (let k = 1; k < half; k += 1) if (mag[k] > bestV) { bestV = mag[k]; best = k; }
    peaks.push(best);
  }
  return peaks;
}

/**
 * 保音色变调 + 变时（一次做完，避免重复搬移带来的二次失真）。
 *
 * @param {Float32Array} x 输入（单声道）
 * @param {number} sampleRate
 * @param {object} opts
 *   ratio: 音高比（>1 升高）。默认 1
 *   stretch: 时长比（输出时长/输入时长）。默认 1
 *   frame: 帧长，默认 2048（22050Hz 下约 93ms，覆盖 100Hz 的 9 个基音周期）
 *   hop: 分析跳步，默认 frame/4
 *   formantPreserve: 是否重施加包络，默认 true
 *   envelopeWidth: 倒谱提升阶数；缺省 max(8, round(sr/1378))，与公开实现同口径
 *   phaseLock: 是否用峰值锁定，默认 true
 * @returns {{ok:true, signal:Float32Array}|{ok:false, code:string, message:string}}
 */
export function formantShift(x, sampleRate, opts = {}) {
  if (!(x instanceof Float32Array) || !x.length) return { ok: false, code: 'BAD_INPUT', message: '输入波形为空' };
  const ratio = opts.ratio ?? 1;
  const stretch = opts.stretch ?? 1;
  if (!Number.isFinite(ratio) || ratio <= 0) return { ok: false, code: 'BAD_RATIO', message: '音高比无效' };
  if (!Number.isFinite(stretch) || stretch <= 0) return { ok: false, code: 'BAD_STRETCH', message: '时长比无效' };

  const N = opts.frame ?? 2048;
  const half = N >> 1;
  const Ha = opts.hop ?? (N >> 2);
  const Hs = Math.max(1, Math.round(Ha * stretch));
  const lift = opts.envelopeWidth ?? Math.min(N >> 2, Math.max(8, Math.round(sampleRate / 1378.125)));
  const formantPreserve = opts.formantPreserve !== false;
  const phaseLock = opts.phaseLock !== false;

  const numFrames = Math.max(1, Math.floor((x.length - N) / Ha) + 1);
  const outLen = (numFrames - 1) * Hs + N;
  const out = new Float64Array(outLen);
  const norm = new Float64Array(outLen);

  // Hann 窗 + 其平方用于重叠相加归一化
  const win = new Float64Array(N);
  for (let i = 0; i < N; i += 1) win[i] = 0.5 - 0.5 * Math.cos((PI2 * i) / (N - 1));

  const prevPhase = new Float64Array(half + 1);
  const synPhase = new Float64Array(half + 1);
  const logMagAvg = new Float64Array(half + 1);
  let first = true;

  // 复用的卷积/谱缓冲，避免每帧分配
  const re = new Float64Array(N), im = new Float64Array(N);
  const mag = new Float64Array(half + 1), phase = new Float64Array(half + 1);
  const newMag = new Float64Array(half + 1), newPhase = new Float64Array(half + 1);
  const logMag = new Float64Array(N);
  const acc = new Float64Array(half + 1); // 记录 dest bin 是否已被峰值覆盖
  const writes = new Int32Array(half + 1); // 每个 dest bin 被写入的次数（用于归一重叠）

  for (let t = 0; t < numFrames; t += 1) {
    const off = t * Ha;
    for (let i = 0; i < N; i += 1) {
      re[i] = (x[off + i] || 0) * win[i];
      im[i] = 0;
    }
    fft(re, im, false);
    for (let k = 0; k <= half; k += 1) {
      mag[k] = Math.hypot(re[k], im[k]);
      phase[k] = Math.atan2(im[k], re[k]);
    }

    // ---- 1) 包络（对 log-magnitude 做时间平滑，避免帧间抖动造成咔哒） ----
    let env = null;
    if (formantPreserve) {
      const alpha = 0.6;
      for (let k = 0; k <= half; k += 1) {
        const lm = Math.log(Math.max(1e-8, mag[k]));
        logMagAvg[k] = first ? lm : alpha * logMagAvg[k] + (1 - alpha) * lm;
        logMag[k] = logMagAvg[k];
        if (k > 0 && k < half) logMag[N - k] = logMagAvg[k];
      }
      env = frameEnvelope(logMag, N, lift);
    }

    newMag.fill(0);
    newPhase.fill(0);
    acc.fill(0);
    writes.fill(0);

    // ---- 2) 峰值锁定搬移 ----
    const peaks = phaseLock ? findPeaks(mag, half) : [];
    // 每个峰的"影响区间"：到相邻峰的中点，**半开区间** [lo, hi) 互不重叠。
    // 若用闭区间，相邻两峰会共同覆盖中点那个 bin，归一化除以 2 会把该 bin 的幅度减半——
    // 268 个峰就有 268 个 bin 被削，实测让"变调比为 1"的包络距离从 0.04 恶化到 0.70。
    const edges = [0];
    for (let i = 1; i < peaks.length; i += 1) edges.push(Math.floor((peaks[i - 1] + peaks[i]) / 2));
    edges.push(half + 1);
    const bounds = [];
    for (let i = 0; i < peaks.length; i += 1) {
      bounds.push({ lo: edges[i], hi: edges[i + 1] - 1, peak: peaks[i] });
    }

    if (phaseLock) {
      for (const { lo, hi, peak } of bounds) {
        if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
        // 峰的瞬时频率（用相邻帧相位差）
        const expectedAdv = (PI2 * peak * Ha) / N;
        const dev = first ? 0 : wrapPhase(phase[peak] - prevPhase[peak] - expectedAdv);
        const instOmega = expectedAdv + dev;
        const destPeak = Math.round(peak * ratio);
        if (destPeak < 1 || destPeak > half) continue;
        // 目标区间的相位按移调后的瞬时频率推进
        const destAdv = instOmega * ratio;
        synPhase[destPeak] = first ? phase[peak] : wrapPhase(synPhase[destPeak] + destAdv);
        // 区间内所有 bin：整段**平移**到 destPeak（宽度不变，不是按比例伸缩）。
        // 谐波主瓣宽度由窗函数决定、与音高无关，所以只该平移不该缩放；
        // 按 k·ratio 逐 bin 映射会让多个源 bin 落到同一目的 bin，
        // 幅度直接相加后同相叠加（实测 ratio=0.7 时峰值放大 124 倍）。
        // 相位保持与峰的相对关系（identity phase locking），区间内波形形状才不会被抹平。
        for (let k = lo; k <= hi; k += 1) {
          const d = destPeak + (k - peak);
          if (d < 1 || d > half) continue;
          newMag[d] += mag[k];
          writes[d] += 1;
          // 同一目的 bin 被多次写入时以最后一次的相位为准（先到先得会让相位取决于遍历顺序）
          synPhase[d] = wrapPhase(synPhase[destPeak] + wrapPhase(phase[k] - phase[peak]));
          acc[d] = 1;
        }
      }
      // 相邻峰的目的区间可能在重叠处重复累加同一份能量，按写入次数归一
      for (let k = 1; k <= half; k += 1) if (writes[k] > 1) newMag[k] /= writes[k];
    }

    // 未被峰值覆盖的 bin：只在**不做峰值锁定**时才走反向映射。
    // 峰值锁定是"前向散射"（源 bin → 目的 bin），若再对未覆盖的目的 bin 做反向映射，
    // 同一份源能量会被搬两次（实测输出增益 140 倍）。峰值锁定下宁可留小空洞——
    // 空洞只影响个别 bin 的幅度，重复累加会直接毁掉整个频谱。
    if (!phaseLock) {
      for (let k = 1; k <= half; k += 1) {
        if (acc[k]) continue;
        const src = k / ratio;
        const i0 = Math.floor(src);
        if (i0 < 1 || i0 >= half) continue;
        const f = src - i0;
        const m = mag[i0] * (1 - f) + mag[Math.min(half, i0 + 1)] * f;
        if (m <= 0) continue;
        newMag[k] += m;
        const expectedAdv = (PI2 * k * Ha) / N;
        const srcExpected = (PI2 * src * Ha) / N;
        const dev = first ? 0 : wrapPhase(phase[i0] - prevPhase[i0] - srcExpected);
        synPhase[k] = first ? phase[i0] : wrapPhase(synPhase[k] + expectedAdv + dev);
        acc[k] = 1;
      }
    }

    // ---- 3) 重施加原包络 + 帧能量归一化 ----
    // 先记下原始帧能量：变调前后响度应当一致，但峰值锁定搬移在低音高比下
    // 会让相邻分音挤到同一批目的 bin、被重叠归一削掉一部分能量（实测 ratio=0.5 时 RMS 掉到 0.39 倍）。
    let eOrig = 0;
    for (let k = 0; k <= half; k += 1) eOrig += mag[k] * mag[k];
    if (formantPreserve && env) {
      let eIn = 0;
      for (let k = 0; k <= half; k += 1) eIn += newMag[k] * newMag[k];
      let eOut = 0;
      for (let k = 0; k <= half; k += 1) {
        const src = k / ratio;
        const i0 = Math.floor(src);
        const f = src - i0;
        const a = env[Math.min(i0, half)];
        const b = env[Math.min(i0 + 1, half)];
        const shiftedEnv = a * (1 - f) + b * f;
        let corr = env[k] / Math.max(1e-8, shiftedEnv);
        if (corr > 8) corr = 8;
        if (corr < 0.125) corr = 0.125;
        newMag[k] *= corr;
        eOut += newMag[k] * newMag[k];
      }
      // 形状修正本身不是能量守恒的，按帧能量补回来（否则稀疏谱会系统性变轻）
      if (eIn > 1e-24 && eOut > 1e-24) {
        const g = Math.sqrt(eIn / eOut);
        for (let k = 0; k <= half; k += 1) newMag[k] *= g;
      }
    }
    // 帧能量归一到原始帧：只改整体增益，不改包络形状
    if (opts.preserveFrameEnergy !== false) {
      let eNow = 0;
      for (let k = 0; k <= half; k += 1) eNow += newMag[k] * newMag[k];
      if (eOrig > 1e-24 && eNow > 1e-24) {
        const g2 = Math.sqrt(eOrig / eNow);
        const gClamped = Math.min(4, Math.max(0.25, g2));
        for (let k = 0; k <= half; k += 1) newMag[k] *= gClamped;
      }
    }

    // ---- 4) 合成帧 ----
    for (let k = 0; k <= half; k += 1) {
      const m = newMag[k];
      const p = synPhase[k];
      re[k] = m * Math.cos(p);
      im[k] = m * Math.sin(p);
      if (k > 0 && k < half) {
        // 实信号共轭对称
        re[N - k] = re[k];
        im[N - k] = -im[k];
      }
    }
    fft(re, im, true);
    const o0 = t * Hs;
    for (let i = 0; i < N; i += 1) {
      const d = o0 + i;
      if (d < outLen) {
        out[d] += re[i] * win[i];
        norm[d] += win[i] * win[i];
      }
    }

    for (let k = 0; k <= half; k += 1) prevPhase[k] = phase[k];
    first = false;
  }

  // 重叠相加归一化。阈值不能取 1e-6：首尾只有一帧覆盖，Hann 窗边缘的 win² 会趋近 0，
  // 除法把数值噪声放大成尖峰（实测末尾样本被放大到 113 倍）。
  // hop = N/4 时稳态 Σwin² ≈ 1.5，取 1e-2 只丢掉真正没有叠加的两端。
  const signal = new Float32Array(outLen);
  const NORM_FLOOR = 1e-2;
  for (let i = 0; i < outLen; i += 1) signal[i] = norm[i] > NORM_FLOOR ? out[i] / norm[i] : 0;
  return { ok: true, signal };
}
