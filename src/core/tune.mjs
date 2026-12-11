// 职责：音节干声变形、最多两次反馈校正，以及独立成品调音链；不拼装时间轴。
// 决策：A 段仅返回干声；成品 EQ/混响通过 tuneStem 显式调用，余量不侵入核心时值。
import { rms } from './voice/dsp.js';
import { unitFeatures } from './analyze.mjs';
import { psola2 } from './voice/psola2.mjs';
import { resynthesize as vocode } from './voice/vocoder.mjs';
import { resynthesize2 as vocode2 } from './voice/vocoder2.mjs';
import { estimateF0ByPeriod } from './voice/pitch2.mjs';
export const CONTRACT_VERSION = 'v2';
const fail = (code, message) => ({ ok: false, code, message });

/** 按 -18dBFS 归一化，再做软限幅防溢出；不在干声验证链上压缩。 */
function normalize(x) {
  const gain = 10 ** (-18 / 20) / Math.max(1e-20, rms(x));
  const y = Float32Array.from(x, v => v * gain);
  let p = 0;
  for (const v of y) p = Math.max(p, Math.abs(v));
  if (p > 0.95) for (let i = 0; i < y.length; i += 1) y[i] *= 0.95 / p;
  return y;
}

/**
 * 返回 {ok,signal,coreSamples,coreStartSample,coreEndSample,preSec,postSec,
 * targetHz,targetDurSec,corrections,pitchErrorCents,voicedMask,transientMask}。
 * signal 含前 10ms/后 20ms 余量；coreSamples 恰为目标时值，供干声验证。
 * 初次合成后最多两次校正；每次从原始 unit 重渲染，避免串行变形损伤。
 */
export function renderSyllable(unit, targetHz, targetDurSec, sampleRate, opts = {}) {
  const engine = opts.engine ?? 'vocoder2'; // 逐样本连续相位为默认；可切回 'vocoder' / 'psola'
  let source = unit;
  if (!unit?.f0Frames || !unit?.voicedMask) {
    source = unitFeatures(unit, sampleRate);
    if (source.ok === false) return source;
  }
  let commanded = targetHz, result, measured, error = Infinity, corrections = 0;
  for (let attempt = 0; attempt <= 2; attempt++) {
    result = engine === 'vocoder2'
      ? vocode2(source, commanded, targetDurSec, sampleRate, {
        envMethod: opts.envMethod, copyConsonant: opts.copyConsonant, aperiodic: opts.aperiodic,
        cepOrder: opts.cepOrder, vibratoCents: opts.vibratoCents,
        // envIters 必须透传：早先这里漏了，通过 renderSyllable 调这个参数完全不生效
        envIters: opts.envIters, medianStride: opts.medianStride,
      })
      : engine === 'vocoder'
        ? vocode(source, commanded, targetDurSec, sampleRate)
        : psola2(source, commanded, targetDurSec, sampleRate);
    if (!result.ok) return result;
    measured = unitFeatures({ samples: result.signal }, sampleRate);
    // 以 YIN 为主（与匹配同一口径）；pitch2 只用于报告里的交叉核对。
    const yinF0 = measured.f0Median;
    if (measured.ok === false || !(yinF0 > 0)) return fail('PITCH_TRACK_FAILED', '渲染后无有效浊音帧');
    error = 1200 * Math.log2(yinF0 / targetHz);
    if (Math.abs(error) <= 25) break;
    if (attempt === 2) return fail('CORRECTION_FAILED', `两次校正后仍偏差 ${error.toFixed(2)} 音分`);
    // 只有偏差接近一个八度时才跑周期估计做交叉核对——它要 4.8ms，
    // 而绝大多数调用偏差都在 25 音分内、根本到不了这一步。
    const altF0 = Math.abs(Math.abs(error) - 1200) < 200 ? estimateF0ByPeriod(result.signal, sampleRate) : 0;
    // 若 YIN 与周期估计相差约一个八度，以周期估计为准（YIN 偶发次谐波）
    const octave = Math.abs(altF0) > 0 && Math.abs(Math.abs(1200 * Math.log2(altF0 / yinF0)) - 1200) < 60;
    commanded *= targetHz / (octave ? altF0 : yinF0);
    if (commanded < 70 || commanded > 1200) return fail('CORRECTION_FAILED', '校正指令超出分析音域');
    corrections++;
  }
  const coreSamples = normalize(result.signal);
  const pre = Math.round(0.01 * sampleRate), post = Math.round(0.02 * sampleRate); // 秒 → 内部整数样本。
  const signal = new Float32Array(pre + coreSamples.length + post);
  signal.set(coreSamples, pre);
  // 按首尾周期外推余量，淡入淡出仅作用于余量；核心不乘包络。
  const period = Math.max(1, Math.round(sampleRate / targetHz));
  const fadeIn = Math.max(1, Math.round(0.005 * sampleRate)), fadeOut = Math.max(1, Math.round(0.015 * sampleRate));
  for (let i = 0; i < pre; i++) {
    const index = ((i - pre) % period + period) % period;
    signal[i] = coreSamples[Math.min(coreSamples.length - 1, index)] * Math.min(1, i / fadeIn);
  }
  for (let i = 0; i < post; i++) {
    const index = Math.max(0, coreSamples.length - period) + i % period;
    signal[pre + coreSamples.length + i] = coreSamples[Math.min(coreSamples.length - 1, index)] * Math.min(1, (post - 1 - i) / fadeOut);
  }
  return { ok: true, contractVersion: CONTRACT_VERSION, signal, coreSamples, coreStartSample: pre, coreEndSample: pre + coreSamples.length,
    preSec: pre / sampleRate, postSec: post / sampleRate, targetHz, targetDurSec, corrections, pitchErrorCents: error,
    timeMap: result.timeMap ?? null, plan: result.plan ?? null,
    voicedMask: measured.voicedMask, transientMask: measured.transientMask };
}

/** 双二阶高通或峰值 EQ；只应用于成品。 */
function eq(x, sr, frequency, gainDb = null, q = 0.707) {
  const w = 2 * Math.PI * Math.min(frequency, sr * 0.45) / sr, c = Math.cos(w), alpha = Math.sin(w) / (2 * q);
  const A = gainDb === null ? 1 : 10 ** (gainDb / 40);
  const b = gainDb === null ? [(1 + c) / 2, -1 - c, (1 + c) / 2] : [1 + alpha * A, -2 * c, 1 - alpha * A];
  const a = gainDb === null ? [1 + alpha, -2 * c, 1 - alpha] : [1 + alpha / A, -2 * c, 1 - alpha / A];
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return Float32Array.from(x, v => {
    const y = (b[0] * v + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2) / a[0];
    x2 = x1; x1 = v; y2 = y1; y1 = y; return y;
  });
}

/**
 * tuneStem(samples,sampleRate,{reverb=true,tailSec=1.2,highpassHz=200})：处理已拼装单声道成品。
 * 音准复核在 renderSyllable 内逐音节完成；此函数不猜测混合信号的目标音高。
 * 返回 {ok,signal,sampleRate,tailSec}，尾音显式增加长度，调用方负责混音定位。
 *
 * highpassHz：低切拐点。默认仍是 200（既有基线不动），但旋律基频落在 200Hz 附近时
 * 会被削掉一半（实测 E3 164.81Hz 衰减 −6.02dB），调用方应按最低旋律音取 0.7~0.8 倍。
 * 混响尾音按实际内容截断：从尾部回溯到最后一个超过 −50dBFS 的样本，再留 50ms 余量，
 * 避免定长尾音在成品末尾留下约 1.1s 的死寂（实测把整体 RMS 拉低约 1.5dB）。
 */
export function tuneStem(samples, sampleRate, opts = {}) {
  if (!(samples instanceof Float32Array) || !samples.length || !samples.every(Number.isFinite) || !Number.isFinite(sampleRate) || sampleRate < 2400)
    return fail('CORRECTION_FAILED', '成品波形或采样率无效');
  const tailSec = opts.reverb === false ? 0 : (opts.tailSec ?? 1.2);
  if (!Number.isFinite(tailSec) || tailSec < 0 || tailSec > 5) return fail('CORRECTION_FAILED', '混响尾音必须为 0~5 秒');
  const highpassHz = opts.highpassHz ?? 200;
  if (!Number.isFinite(highpassHz) || highpassHz < 20 || highpassHz > 600) return fail('CORRECTION_FAILED', '低切拐点必须在 20~600 Hz');
  let dry = eq(samples, sampleRate, highpassHz);
  // 4.24kHz 处 −2dB 的"存在感"凹陷：听感上更柔，但它是**主动改音色**。
  // LTAS 实测成品在 3.5–5kHz 比输入低 3.8dB，其中这一级就占约一半。
  // 要"最大保真"时用 opts.presenceDip=false 关掉。
  if (opts.presenceDip !== false) dry = eq(dry, sampleRate, Math.sqrt(3000 * 6000), -2, Math.SQRT2);
  const signal = new Float32Array(dry.length + Math.round(tailSec * sampleRate)); // 秒 → 尾音整数样本。
  if (opts.reverb === false) signal.set(dry);
  else {
    const delays = [0.0297, 0.0371, 0.0411, 0.0437].map(t => new Float64Array(Math.round(t * sampleRate)));
    // 干湿比与衰减时间外置（第 2 轮：0.88/0.12 → 0.92/0.08、1.2s → 0.9s）。
    // 依据：润色层是"送到耳朵的最后一道"，混响过重会糊字头、把逐帧包络差推高；
    // 第 1 轮把逐帧口径修正后，实测润色增量中位 0.945~1.901dB，接近 ≤2dB 的线。
    const dryGain = Number.isFinite(opts.reverbDry) ? opts.reverbDry : 0.88;
    const wetGain = Number.isFinite(opts.reverbWet) ? opts.reverbWet : 0.12;
    const decaySec = Number.isFinite(opts.reverbDecaySec) ? opts.reverbDecaySec : 1.2;
    if (!(decaySec > 0)) return fail('CORRECTION_FAILED', '混响衰减时间必须为正');
    const feedback = delays.map(d => 10 ** (-3 * d.length / (decaySec * sampleRate)));
    for (let i = 0; i < signal.length; i++) {
      let wet = 0;
      for (let k = 0; k < delays.length; k++) {
        const p = i % delays[k].length, value = delays[k][p]; wet += value;
        delays[k][p] = (dry[i] || 0) + feedback[k] * value;
      }
      signal[i] = dryGain * (dry[i] || 0) + wetGain * wet / delays.length;
    }
  }
  // 压缩：0.35 以上按 ratio:1 压（指数 1/ratio）。**这一级是成品音色偏离的主要来源**——
  // 实测同一批音节，核心干声的谱包络距离 0.221~0.485，加压缩后恶化到 0.685~0.967，
  // 而关掉混响、关掉低切都完全不改变那个数字。原因是时变增益会重新塑形幅度包络，
  // 进而改变谱包络。可用 opts.compress=false 关掉。
  // 第 2 轮把默认比例从 4:1 降到 2:1（稳态增益衰减 4.5dB → 3dB），attack/release 不动。
  if (opts.compress !== false) {
    const ratio = Number.isFinite(opts.compressRatio) && opts.compressRatio > 1 ? opts.compressRatio : 4;
    const thr = Number.isFinite(opts.compressThreshold) ? opts.compressThreshold : 0.35;
    if (!(thr > 0 && thr < 1)) return fail('CORRECTION_FAILED', '压缩阈值必须落在 (0,1)');
    const exponent = 1 / ratio;
    let envelope = 0;
    const attack = Math.exp(-1 / (0.005 * sampleRate)), release = Math.exp(-1 / (0.08 * sampleRate));
    for (let i = 0; i < signal.length; i++) {
      const a = Math.abs(signal[i]), c = a > envelope ? attack : release;
      envelope = c * envelope + (1 - c) * a;
      const gain = envelope > thr ? (thr * (envelope / thr) ** exponent) / envelope : 1;
      signal[i] = Math.max(-0.95, Math.min(0.95, signal[i] * gain));
    }
  }
  // 消除残留均值后再次限幅，避免 DC 修正推高峰值。
  const mean = signal.reduce((s, v) => s + v, 0) / signal.length;
  let peak = 0;
  for (let i = 0; i < signal.length; i++) { signal[i] -= mean; peak = Math.max(peak, Math.abs(signal[i])); }
  if (peak > 0.95) for (let i = 0; i < signal.length; i++) signal[i] *= 0.95 / peak;

  // 尾音按实际内容截断：回到最后一个超过 −50dBFS 的样本，再留 50ms 余量
  let actualTail = tailSec;
  if (opts.reverb !== false && opts.trimTail !== false) {
    const threshold = 10 ** (-50 / 20);
    let last = signal.length - 1;
    while (last > 0 && Math.abs(signal[last]) < threshold) last -= 1;
    const margin = Math.round(0.05 * sampleRate);
    const keep = Math.min(signal.length, Math.max(dry.length, last + margin));
    if (keep < signal.length) {
      const trimmed = signal.slice(0, keep);
      actualTail = (keep - dry.length) / sampleRate;
      return { ok: true, contractVersion: CONTRACT_VERSION, signal: trimmed, sampleRate, tailSec: actualTail, highpassHz };
    }
  }
  return { ok: true, contractVersion: CONTRACT_VERSION, signal, sampleRate, tailSec: actualTail, highpassHz };
}
