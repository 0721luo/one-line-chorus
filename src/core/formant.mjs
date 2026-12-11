// 职责：音色保真度指标——衡量"变调后音色是否还像原来"。
//
// 核心指标 formantDistance：两边各取中间一帧，Hann 窗 → FFT → 对数幅度 → 实倒谱 →
// 低 quefrency 提升（liftering）得平滑谱包络 → 两边包络在对数幅度域的 RMSE。
// 数值越小说明谱包络（共振峰位置）被保留得越好。
// 口径参考 audiojs/shift 的 scripts/metrics.js（MIT），便于和公开数据横向对比：
// 该库实测 formant 算法 0.765、psola 2.336、wsola 2.358、lola 2.342。

import { fft } from './voice/dsp.js';

const PI2 = Math.PI * 2;

function activeRegion(data, thresh = 1e-4) {
  const n = data.length;
  let peak = 0;
  for (let i = 0; i < n; i += 1) { const v = Math.abs(data[i]); if (v > peak) peak = v; }
  if (peak < 1e-12) return { start: 0, end: n };
  const floor = Math.max(thresh, peak * 1e-3);
  let start = 0;
  while (start < n && Math.abs(data[start]) < floor) start += 1;
  let end = n;
  while (end > start && Math.abs(data[end - 1]) < floor) end -= 1;
  if (end - start < 16) return { start: 0, end: n };
  return { start, end };
}

/**
 * 实倒谱谱包络（对数幅度域）。
 * @param {Float32Array} buf
 * @param {number} sampleRate
 * @param {number} N 帧长（2 的幂）
 * @param {number} lift 倒谱提升阶数；缺省 max(8, N/64)
 * @returns {Float64Array} 长度 N/2+1 的对数包络
 */
export function cepstralLogEnvelope(buf, sampleRate, N = 2048, lift) {
  const half = N >> 1;
  const { start: a, end: b } = activeRegion(buf);
  const len = b - a;
  const pos = a + Math.max(0, Math.floor((len - N) / 2));
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < N; i += 1) {
    const x = buf[pos + i] || 0;
    re[i] = x * (0.5 - 0.5 * Math.cos((PI2 * i) / (N - 1)));
  }
  fft(re, im, false);
  // 对数幅度谱（实偶对称）
  const logMag = new Float64Array(N);
  for (let k = 0; k <= half; k += 1) {
    const m = Math.hypot(re[k], im[k]);
    const v = Math.log(Math.max(1e-8, m));
    logMag[k] = v;
    if (k > 0 && k < half) logMag[N - k] = v;
  }
  // 逆变换 → 实倒谱
  const cr = Float64Array.from(logMag), ci = new Float64Array(N);
  fft(cr, ci, true);
  // 低 quefrency 提升
  const keep = lift ?? Math.max(8, Math.round(N / 64));
  const lr = new Float64Array(N), li = new Float64Array(N);
  lr[0] = cr[0];
  const c = Math.min(keep, half - 1);
  for (let n = 1; n < c; n += 1) { lr[n] = cr[n]; lr[N - n] = cr[N - n]; }
  fft(lr, li, false);
  const env = new Float64Array(half + 1);
  for (let k = 0; k <= half; k += 1) env[k] = lr[k];
  return env;
}

/**
 * 谱包络距离（对数幅度域 RMSE）。越小越好。
 *
 * gainInvariant（默认 true）会先各自减去包络均值再比——衡量的是**形状**，
 * 不受整体电平影响。这点很关键：不做去均值时，"同一信号放大 2 倍"也会得到 0.68 的距离，
 * 指标就变成在测电平而不是音色。
 * 传 gainInvariant:false 可复现 audiojs/shift 的原始口径（其公布值 0.765 等即为此口径），
 * 便于横向对比。
 */
export function formantDistance(inBuf, outBuf, sampleRate, N = 2048, opts = {}) {
  const gainInvariant = opts.gainInvariant !== false;
  // 默认只比 5kHz 以内：语音的共振峰（F1~F4）都在这个范围，更高的频段在带限素材里
  // 只有数值噪声底，对数域噪声的微小差异会把距离整体抬高（实测 2.7kHz 以上的 RMSE
  // 占总距离的一半以上，而那里根本没有信号）。
  const maxHz = opts.maxHz ?? 5000;
  const ea = cepstralLogEnvelope(inBuf, sampleRate, N);
  const eb = cepstralLogEnvelope(outBuf, sampleRate, N);
  const kMax = Math.min(ea.length, eb.length, Math.max(2, Math.floor((maxHz * N) / sampleRate) + 1));
  let ma = 0, mb = 0;
  if (gainInvariant) {
    for (let k = 0; k < kMax; k += 1) { ma += ea[k]; mb += eb[k]; }
    ma /= kMax; mb /= kMax;
  }
  let s = 0;
  for (let k = 0; k < kMax; k += 1) {
    const d = (ea[k] - ma) - (eb[k] - mb);
    s += d * d;
  }
  return Math.sqrt(s / kMax);
}

/**
 * 逐帧比较两段信号的谱包络差，返回中位数与 P90（dB）。
 *
 * 为什么需要它：`formantDistance` 只在各自的**活跃区中间取一帧**比较。
 * 两段信号只要内容对齐不完美（比如干声与加了混响的湿声），
 * 选中的那一帧可能落在不同音节上，单个数字就会失真。
 * 这里改成在同一时间网格上逐帧比、再取中位数，对"整段被改了多少"更稳。
 *
 * 只在**两侧都有能量**的帧上统计（低于 thresh 的帧跳过），避免拿静音帧充数。
 * @returns {{medianDb:number, p90Db:number, frames:number}|null}
 */
export function frameWiseEnvelopeDelta(a, b, sampleRate, N = 2048, opts = {}) {
  if (!(a instanceof Float32Array) || !(b instanceof Float32Array)) return null;
  const maxHz = opts.maxHz ?? 5000;
  const thresh = opts.thresh ?? 1e-4;
  const hop = N >> 1;
  const n = Math.min(a.length, b.length);
  if (n < N) return null;
  const kMax = Math.max(2, Math.floor((maxHz * N) / sampleRate) + 1);
  const vals = [];
  for (let off = 0; off + N <= n; off += hop) {
    let ea = 0, eb = 0;
    for (let i = 0; i < N; i += 1) { ea += a[off + i] ** 2; eb += b[off + i] ** 2; }
    if (Math.sqrt(ea / N) < thresh || Math.sqrt(eb / N) < thresh) continue;
    const la = cepstralLogEnvelope(a.subarray(off, off + N), sampleRate, N);
    const lb = cepstralLogEnvelope(b.subarray(off, off + N), sampleRate, N);
    let ma = 0, mb = 0;
    for (let k = 0; k < kMax; k += 1) { ma += la[k]; mb += lb[k]; }
    ma /= kMax; mb /= kMax;
    let s = 0;
    for (let k = 0; k < kMax; k += 1) { const d = (la[k] - ma) - (lb[k] - mb); s += d * d; }
    // cepstralLogEnvelope 返回的是**对数幅度**（ln|X|），换算 dB 要用 20/ln10 = 8.6859。
    // 早先这里用了功率的系数 4.3429，于是所有 polishDeltaDb 只有真值的一半
    // （GPT-6.2 审核指出：同文件 LTAS 那处对的是 ln 功率，用 4.3429 才是对的）。
    vals.push(Math.sqrt(s / kMax) * 8.685889638);
  }
  if (!vals.length) return null;
  vals.sort((x, y) => x - y);
  return {
    medianDb: +vals[vals.length >> 1].toFixed(3),
    p90Db: +vals[Math.floor(vals.length * 0.9)].toFixed(3),
    frames: vals.length,
  };
}

/** RMS / 峰值 / 有效区长度，用于报告。 */
export function rmsOf(x) {
  let s = 0;
  for (let i = 0; i < x.length; i += 1) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}

export function peakOf(x) {
  let p = 0;
  for (let i = 0; i < x.length; i += 1) { const v = Math.abs(x[i]); if (v > p) p = v; }
  return p;
}

/**
 * 长时平均谱（LTAS）：整段信号在活跃帧上的平均功率谱，取对数。
 * 这是判断"是不是同一个人"的标准做法——逐音节比较看的是单帧是否像，
 * LTAS 看的是**整段的声音重心**（嗓音的长期谱倾斜、共振峰的整体位置），
 * 两者互相独立：一个引擎可能逐帧都对，但整体偏亮/偏暗。
 * @returns {Float64Array|null} 对数平均谱，长度 N/2+1；无活跃帧时返回 null
 */
export function longTermLogSpectrum(buf, sampleRate, N = 2048, opts = {}) {
  if (!(buf instanceof Float32Array) || buf.length < N) return null;
  const thresh = opts.thresh ?? 1e-4;
  const hop = N >> 1;
  const acc = new Float64Array(N / 2 + 1);
  const re = new Float64Array(N), im = new Float64Array(N);
  let frames = 0;
  for (let off = 0; off + N <= buf.length; off += hop) {
    let e = 0;
    for (let i = 0; i < N; i += 1) e += buf[off + i] * buf[off + i];
    if (Math.sqrt(e / N) < thresh) continue; // 跳过静音帧，否则 LTAS 被底噪主导
    for (let i = 0; i < N; i += 1) { re[i] = buf[off + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1))); im[i] = 0; }
    fft(re, im, false);
    for (let k = 0; k <= N / 2; k += 1) acc[k] += re[k] * re[k] + im[k] * im[k];
    frames += 1;
  }
  if (!frames) return null;
  const out = new Float64Array(N / 2 + 1);
  for (let k = 0; k <= N / 2; k += 1) out[k] = Math.log(acc[k] / frames + 1e-12);
  return out;
}

/**
 * 两段信号的 LTAS 距离：去均值后的对数谱 RMSE（dB），以及谱倾斜差。
 * 增益不变（去均值），只看形状。
 * @returns {{rmseDb:number, tiltDb:number, corr:number}|null}
 */
export function ltasDistance(a, b, sampleRate, N = 2048, opts = {}) {
  const maxHz = opts.maxHz ?? 5000;
  const ea = longTermLogSpectrum(a, sampleRate, N, opts);
  const eb = longTermLogSpectrum(b, sampleRate, N, opts);
  if (!ea || !eb) return null;
  const kMax = Math.min(ea.length, eb.length, Math.max(2, Math.floor((maxHz * N) / sampleRate) + 1));
  let ma = 0, mb = 0;
  for (let k = 0; k < kMax; k += 1) { ma += ea[k]; mb += eb[k]; }
  ma /= kMax; mb /= kMax;
  let s = 0, sa = 0, sb = 0, cab = 0;
  for (let k = 0; k < kMax; k += 1) {
    const da = ea[k] - ma, db = eb[k] - mb;
    s += (da - db) * (da - db);
    sa += da * da; sb += db * db; cab += da * db;
  }
  // 谱倾斜：低频段与高频段的平均差之比（正值=比参考更亮）
  const lowEnd = Math.max(1, Math.floor(kMax * 0.15)), highStart = Math.floor(kMax * 0.55);
  let la = 0, lb = 0, ha = 0, hb = 0, nl = 0, nh = 0;
  for (let k = 1; k < lowEnd; k += 1) { la += ea[k] - ma; lb += eb[k] - mb; nl += 1; }
  for (let k = highStart; k < kMax; k += 1) { ha += ea[k] - ma; hb += eb[k] - mb; nh += 1; }
  const tiltA = nl && nh ? (ha / nh) - (la / nl) : 0;
  const tiltB = nl && nh ? (hb / nh) - (lb / nl) : 0;
  return {
    // 注意：`longTermLogSpectrum` 累加的是**功率**谱再取对数，所以换算 dB 要用 10/ln10 = 4.343。
    // 早先这里用的是振幅谱的 20/ln10 = 8.686，把 rmseDb 和 tiltDb 都放大了整一倍
    // （GPT 代码审查指出，见 task-log 第二十四节）。
    rmseDb: +(Math.sqrt(s / kMax) * 4.3429448).toFixed(2),
    tiltDb: +((tiltB - tiltA) * 4.3429448).toFixed(2),
    corr: +(sa > 0 && sb > 0 ? cab / Math.sqrt(sa * sb) : 0).toFixed(3),
  };
}

/**
 * 谱包络的相关性（0~1）。和 formantDistance 互补：
 * 距离对绝对电平差敏感，相关系数忽略整体平移，只看包络形状。
 */
export function envelopeCorrelation(inBuf, outBuf, sampleRate, N = 2048) {
  const a = cepstralLogEnvelope(inBuf, sampleRate, N);
  const b = cepstralLogEnvelope(outBuf, sampleRate, N);
  const n = Math.min(a.length, b.length);
  let ma = 0, mb = 0;
  for (let k = 0; k < n; k += 1) { ma += a[k]; mb += b[k]; }
  ma /= n; mb /= n;
  let sab = 0, sa = 0, sb = 0;
  for (let k = 0; k < n; k += 1) {
    const da = a[k] - ma, db = b[k] - mb;
    sab += da * db; sa += da * da; sb += db * db;
  }
  return sab / Math.sqrt(sa * sb + 1e-30);
}
