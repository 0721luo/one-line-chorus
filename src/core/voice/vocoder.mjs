// 职责：Vocaloid 式「源-滤波器」重合成——用歌手的谱包络塑形目标音高的激励，而不是搬移时域颗粒。
// 决策：包络走倒谱平滑（保留共振峰），谐波幅度沿用源的高次结构（保留气声与粗糙度），相位按谐波累积。
import { fft } from './dsp.js';

const FRAME = 1024;
const HOP = 256;
const CEP_ORDER = 26;
const TWO_PI = 2 * Math.PI;

/** 实倒谱平滑得到幅度包络（长度 frame/2+1）。 */
function cepstralEnvelope(mag, frame, order = CEP_ORDER) {
  const half = frame / 2;
  const logMag = new Float64Array(frame);
  for (let k = 0; k <= half; k += 1) logMag[k] = Math.log(mag[k] + 1e-9);
  for (let k = half + 1; k < frame; k += 1) logMag[k] = logMag[frame - k];
  const re = Float64Array.from(logMag), im = new Float64Array(frame);
  fft(re, im, false); // 倒谱域
  for (let q = order + 1; q < frame - order; q += 1) { re[q] = 0; im[q] = 0; }
  fft(re, im, true);
  const env = new Float64Array(half + 1);
  for (let k = 0; k <= half; k += 1) env[k] = Math.exp(Math.max(-30, Math.min(30, re[k])));
  return env;
}

function frameMagnitude(x, off, frame) {
  const re = new Float64Array(frame), im = new Float64Array(frame);
  for (let i = 0; i < frame; i += 1) {
    const s = off + i < x.length ? x[off + i] : 0;
    re[i] = s * (0.5 - 0.5 * Math.cos(TWO_PI * i / (frame - 1)));
  }
  fft(re, im, false);
  const mag = new Float64Array(frame / 2 + 1);
  for (let k = 0; k <= frame / 2; k += 1) mag[k] = Math.hypot(re[k], im[k]);
  return mag;
}

/**
 * @param {object} unit 含 samples / f0Frames / voicedMask / transientMask
 * @param {number} targetHz 目标基频
 * @param {number} targetDurSec 目标时值
 * @returns {{ok:boolean, signal?:Float32Array, code?:string, message?:string}}
 */
export function resynthesize(unit, targetHz, targetDurSec, sampleRate, opts = {}) {
  const x = unit?.samples, mask = unit?.voicedMask, f0Frames = unit?.f0Frames;
  if (!(x instanceof Float32Array) || !x.length) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '缺少波形' };
  if (!Number.isFinite(targetHz) || targetHz < 70 || targetHz > 1200) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '目标音高越界' };
  const srcDur = x.length / sampleRate;
  const stretch = targetDurSec / srcDur;
  if (!(stretch >= 0.5 && stretch <= 2)) return { ok: false, code: 'NO_FEASIBLE_MATCH', message: '时长比越界' };

  const vibDepthCents = opts.vibratoCents ?? 0;
  const cepOrder = opts.cepOrder ?? CEP_ORDER;
  const residualMix = opts.residualMix ?? 1;
  const length = Math.round(targetDurSec * sampleRate);
  const frames = Math.ceil(length / HOP) + 1;
  const out = new Float64Array(length + FRAME);
  const norm = new Float64Array(length + FRAME);
  const win = Float64Array.from({ length: FRAME }, (_, i) => 0.5 - 0.5 * Math.cos(TWO_PI * i / (FRAME - 1)));
  const binHz = sampleRate / FRAME;
  const phases = new Float64Array(FRAME);

  for (let t = 0; t < frames; t += 1) {
    const outPos = t * HOP;
    const srcPos = Math.round(outPos / stretch);
    const srcFrameIndex = Math.floor(srcPos / HOP);
    const srcOff = srcFrameIndex * HOP;
    const mag = frameMagnitude(x, srcOff, FRAME);
    const env = cepstralEnvelope(mag, FRAME, cepOrder);
    const voiced = mask ? mask[Math.min(mask.length - 1, srcFrameIndex)] === 1 : true;
    // 颤音默认关闭（Codex 分析：无条件加 ±20 音分颤音会把 HNR 拉低 9dB 以上），需要时显式打开。
    const vib = outPos / sampleRate;
    const f0 = targetHz * 2 ** ((vibDepthCents * Math.sin(TWO_PI * 5.5 * vib)) / 1200);

    const re = new Float64Array(FRAME), im = new Float64Array(FRAME);
    if (voiced) {
      const srcF0 = f0Frames ? f0Frames[Math.min(f0Frames.length - 1, srcFrameIndex)] : targetHz;
      const base = srcF0 >= 70 && srcF0 <= 1200 ? srcF0 : targetHz;
      const maxH = Math.floor(Math.min(5000, sampleRate / 2) / f0);
      for (let h = 1; h <= maxH; h += 1) {
        const hz = h * f0;
        const pos = hz / binHz;
        const k0 = Math.floor(pos), fr = pos - k0;
        if (k0 < 1 || k0 + 1 >= FRAME / 2) continue;
        // 细结构按"谐波序号"从源取：第 h 次谐波（源 h×srcF0）的幅度/包络比，避免取到谐波间的泄漏。
        const srcK = Math.min(mag.length - 1, Math.round((h * base) / binHz));
        const srcEnv = env[Math.min(env.length - 1, srcK)] + 1e-9;
        const fine = Math.min(20, Math.max(0.05, mag[srcK] / srcEnv)) ** residualMix;
        const outK = Math.min(env.length - 1, Math.round(hz / binHz));
        // Hann 窗的峰值系数为 2；分数 bin 线性分摊，避免整数取整丢能量。
        const amp = env[outK] * fine * 2;
        phases[h % FRAME] += TWO_PI * h * f0 * HOP / sampleRate;
        const ph = phases[h % FRAME];
        const valRe = amp * Math.cos(ph), valIm = amp * Math.sin(ph);
        re[k0] += valRe * (1 - fr); im[k0] += valIm * (1 - fr);
        re[k0 + 1] += valRe * fr; im[k0 + 1] += valIm * fr;
        re[FRAME - k0] += valRe * (1 - fr); im[FRAME - k0] -= valIm * (1 - fr);
        re[FRAME - k0 - 1] += valRe * fr; im[FRAME - k0 - 1] -= valIm * fr;
      }
    } else {
      for (let k = 1; k < FRAME / 2; k += 1) {
        const amp = env[k] * 0.35;
        const ph = (k * 2654435761 % 1000) / 1000 * TWO_PI;
        re[k] = amp * Math.cos(ph); im[k] = amp * Math.sin(ph);
        re[FRAME - k] = re[k]; im[FRAME - k] = -im[k];
      }
    }
    fft(re, im, true);
    for (let i = 0; i < FRAME; i += 1) {
      const d = outPos + i;
      if (d >= out.length) break;
      out[d] += re[i] * win[i];
      norm[d] += win[i];
    }
  }

  const signal = new Float32Array(length);
  for (let i = 0; i < length; i += 1) signal[i] = norm[i] > 1e-9 ? out[i] / norm[i] : 0;
  // 电平校准：OLA 的窗归一化与谐波模型之间存在常数增益差，直接按源 RMS 对齐，避免每档变调电平漂移。
  {
    let srcE = 0, outE = 0;
    const n = Math.min(x.length, signal.length);
    for (let i = 0; i < n; i += 1) { srcE += x[i] * x[i]; outE += signal[i] * signal[i]; }
    if (outE > 1e-12) {
      const g = Math.sqrt(srcE / outE);
      for (let i = 0; i < signal.length; i += 1) signal[i] *= g;
    }
  }
  // 首尾 5ms/15ms 淡入淡出，避免拼接咔哒
  const fadeIn = Math.round(0.005 * sampleRate), fadeOut = Math.round(0.015 * sampleRate);
  for (let i = 0; i < fadeIn && i < length; i += 1) signal[i] *= i / fadeIn;
  for (let i = 0; i < fadeOut && i < length; i += 1) signal[length - 1 - i] *= i / fadeOut;
  return { ok: true, signal };
}
