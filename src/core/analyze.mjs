// 职责：保守切分与可复算音节特征；不凑段数，清音不填补基频。
// 决策：1024/256 YIN；附带局部 samples/sampleRate，来源区间始终为原 take 样本。
import { fft, rms } from './voice/dsp.js';
import { yinFrame } from './voice/pitch.js';
import { resolveOctaveTrack } from './voice/octave.mjs';

export const CONTRACT_VERSION = 'v2';
const fail = (code, message) => ({ ok: false, code, message });
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };

/** 取得窗口谱、能量和正向谱通量；包含末尾补零帧。 */
function framesOf(x) {
  const frames = [], average = new Float64Array(513);
  let previous = new Float64Array(513);
  for (let off = 0; off < x.length; off += 256) {
    const raw = new Float32Array(1024), re = new Float64Array(1024), im = new Float64Array(1024);
    let energy = 0;
    for (let j = 0; j < 1024; j++) {
      raw[j] = x[off + j] || 0; energy += raw[j] ** 2;
      re[j] = raw[j] * (0.5 - 0.5 * Math.cos(2 * Math.PI * j / 1023));
    }
    fft(re, im);
    let flux = 0, total = 0;
    const mag = new Float64Array(513);
    for (let k = 0; k <= 512; k++) {
      mag[k] = Math.hypot(re[k], im[k]); average[k] += mag[k] ** 2;
      flux += Math.max(0, mag[k] - previous[k]); total += mag[k];
    }
    frames.push({ raw, energy: energy / 1024, flux: flux / (total + 1e-12) }); previous = mag;
  }
  for (let k = 0; k <= 512; k++) average[k] /= Math.max(1, frames.length);
  return { frames, average };
}

/** 六阶 LPC 的复根（Durand–Kerner）；不稳定或不足三个共轭极点则返回 null。 */
function formants(frames, mask, sr) {
  const r = new Float64Array(7);
  for (let t = 0; t < frames.length; t++) if (mask[t]) {
    const x = frames[t].raw, y = new Float64Array(1024);
    for (let i = 1; i < 1024; i++) y[i] = (x[i] - 0.97 * x[i - 1]) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / 1023));
    for (let k = 0; k <= 6; k++) for (let i = k; i < 1024; i++) r[k] += y[i] * y[i - k];
  }
  if (r[0] < 1e-10) return null;
  let a = [1], err = r[0];
  for (let k = 1; k <= 6; k++) {
    let s = r[k]; for (let j = 1; j < k; j++) s += a[j] * r[k - j];
    const reflection = -s / err;
    if (!Number.isFinite(reflection) || Math.abs(reflection) >= 1) return null;
    const b = [...a, reflection];
    for (let j = 1; j < k; j++) b[j] = a[j] + reflection * a[k - j];
    a = b; err *= 1 - reflection ** 2;
  }
  const mul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  const roots = Array.from({ length: 6 }, (_, k) => [0.9 * Math.cos((k + 0.2) * Math.PI / 3), 0.9 * Math.sin((k + 0.2) * Math.PI / 3)]);
  let converged = false;
  for (let it = 0; it < 150; it++) {
    let change = 0;
    for (let i = 0; i < 6; i++) {
      let p = [1, 0], d = [1, 0];
      for (let j = 1; j <= 6; j++) { p = mul(p, roots[i]); p[0] += a[j]; }
      for (let j = 0; j < 6; j++) if (i !== j) d = mul(d, [roots[i][0] - roots[j][0], roots[i][1] - roots[j][1]]);
      const den = d[0] ** 2 + d[1] ** 2;
      if (den < 1e-25) return null;
      const dr = (p[0] * d[0] + p[1] * d[1]) / den, di = (p[1] * d[0] - p[0] * d[1]) / den;
      roots[i][0] -= dr; roots[i][1] -= di; change = Math.max(change, Math.hypot(dr, di));
    }
    if (change < 1e-9) { converged = true; break; }
  }
  if (!converged) return null;
  const hz = roots.filter(z => z[1] > 0 && Math.hypot(...z) < 1).map(z => ({
    f: Math.atan2(z[1], z[0]) * sr / (2 * Math.PI), bw: -sr * Math.log(Math.hypot(...z)) / Math.PI,
  })).filter(z => z.f > 90 && z.f < Math.min(5500, sr / 2) && z.bw < 700).map(z => z.f).sort((a, b) => a - b);
  return hz.length === 3 ? hz : null;
}

/**
 * unit.samples 必须是该音节的局部波形；start/endSample 是来源坐标，不再次切片。
 * 返回完整单元（含契约特征及 transientMask、frameSize、hopSize、durationSec）。
 */
export function unitFeatures(unit, sampleRate) {
  const x = unit?.samples;
  if (!(x instanceof Float32Array) || !x.length || !x.every(Number.isFinite) || !Number.isFinite(sampleRate) || sampleRate < 2400)
    return fail('PITCH_TRACK_FAILED', '需要非空有限 Float32Array 和至少 2400Hz 采样率');
  const { frames, average } = framesOf(x), n = frames.length;
  const f0Frames = new Float32Array(n), rawMask = new Uint8Array(n), voicedMask = new Uint8Array(n), transientMask = new Uint8Array(n);
  for (let t = 0; t < n; t++) {
    const { raw } = frames[t], y = yinFrame(raw, sampleRate, { minF0: 70, maxF0: 1200, threshold: 0.12 });
    let corr = 0, ea = 0, eb = 0;
    const lag = y.f0 > 0 ? Math.round(sampleRate / y.f0) : 1024;
    for (let j = 0; j + lag < 1024; j++) { corr += raw[j] * raw[j + lag]; ea += raw[j] ** 2; eb += raw[j + lag] ** 2; }
    rawMask[t] = y.f0 > 0 && corr / Math.sqrt(ea * eb + 1e-30) >= 0.5 ? 1 : 0;
    f0Frames[t] = rawMask[t] ? y.f0 : 0;
    const prev = frames[Math.max(0, t - 1)];
    transientMask[t] = t > 0 && frames[t].flux > 0.3 && Math.abs(Math.log2((frames[t].energy + 1e-12) / (prev.energy + 1e-12))) > 0.8 ? 1 : 0;
  }
  for (let t = 0; t < n; t++) {
    // 中值掩码抑制孤立浊音；原始清音仍保持 0，绝不补正数。
    const votes = rawMask[Math.max(0, t - 1)] + rawMask[t] + rawMask[Math.min(n - 1, t + 1)];
    voicedMask[t] = rawMask[t] && votes >= 2 ? 1 : 0;
    if (!voicedMask[t]) f0Frames[t] = 0;
  }
  // 八度消歧：YIN 在高次谐波强时会锁到 2×f0、弱基频时锁到 f0/2；
  // 用"奇次谐波是否存在"在 {f/2, f, 2f} 里重选，使逐帧 f0 与谱证据一致。
  resolveOctaveTrack(f0Frames, x, sampleRate, { frame: 1024, hop: 256 });
  // 残余离群帧修正：只修**孤立**的疑似八度误判，保留真实的持续音高走向（滑音、转音）。
  // 判据用**邻域中位**而不是全字中位——滑音的邻域中位会跟着走，不会被判为离群；
  // 只有当某一帧与前后 ±3 帧的中位相差超过三全音时，才认为它是孤立的倍频/次谐波误判。
  {
    const voicedIdx = [];
    for (let i = 0; i < f0Frames.length; i += 1) if (voicedMask[i] === 1 && f0Frames[i] > 0) voicedIdx.push(i);
    const fixed = [];
    for (const i of voicedIdx) {
      const neigh = [];
      for (const j of voicedIdx) {
        if (j === i || Math.abs(j - i) > 3) continue;
        neigh.push(f0Frames[j]);
      }
      if (neigh.length < 2) continue;
      const local = median(neigh);
      if (!(local > 0)) continue;
      if (Math.abs(12 * Math.log2(f0Frames[i] / local)) > 6.5) { f0Frames[i] = local; fixed.push(i); }
    }
  }
  const ltas = new Float32Array(513), factor = 2 ** (1 / 6);
  for (let k = 0; k <= 512; k++) {
    const lo = Math.max(0, Math.floor(k / factor)), hi = Math.min(512, Math.ceil(k * factor));
    let sum = 0; for (let j = lo; j <= hi; j++) sum += average[j];
    ltas[k] = 10 * Math.log10(sum / (hi - lo + 1) + 1e-20);
  }
  return { ...unit, sampleRate, durationSec: x.length / sampleRate, // 样本数 → 对外秒。
    f0Median: median(f0Frames.filter((f, i) => voicedMask[i] && f > 0)), f0Frames, voicedMask, transientMask,
    rmsDb: 20 * Math.log10(rms(x) + 1e-20), formantsHz: formants(frames, voicedMask, sampleRate), ltas, frameSize: 1024, hopSize: 256 };
}

/**
 * opts: {takeId, expectedCount, boundaries?: number[]}；手工 boundaries 用秒，含首尾。
 * 成功 {ok:true,units,reason:null,code:null}；失败严格使用统一错误对象。
 */
export function segmentTake(samples, sampleRate, opts = {}) {
  const bad = message => fail('SEGMENT_LOW_CONFIDENCE', message);
  if (!(samples instanceof Float32Array) || !samples.length || !samples.every(Number.isFinite) || !Number.isFinite(sampleRate) || sampleRate < 2400)
    return bad('输入波形或采样率无效');
  if (!Number.isInteger(opts.expectedCount) || opts.expectedCount < 1) return bad('必须明确 expectedCount，不能推断字序');
  let bounds;
  if (opts.boundaries !== undefined) {
    if (!Array.isArray(opts.boundaries) || !opts.boundaries.every(Number.isFinite)) return bad('手工边界必须为秒数组');
    bounds = opts.boundaries.map(t => Math.round(t * sampleRate)); // 对外秒 → 内部整数样本。
  } else {
    const { frames } = framesOf(samples), peaks = [];
    for (let i = 1; i < frames.length - 1; i++) if (frames[i].flux > 0.25 && frames[i].flux >= frames[i - 1].flux && frames[i].flux > frames[i + 1].flux) peaks.push(i);
    bounds = [0];
    for (let i = 2; i < frames.length - 2; i++) {
      const e = frames[i].energy;
      const local = Math.max(frames[i - 2].energy, frames[i + 2].energy);
      if (e <= frames[i - 1].energy && e < frames[i + 1].energy && e < local * 0.6 && peaks.some(p => Math.abs(p - i) <= 2)) {
        const point = Math.min(samples.length, i * 256 + 512);
        if (point - bounds.at(-1) >= sampleRate * 0.08) bounds.push(point);
      }
    }
    bounds.push(samples.length);
  }
  if (bounds.length !== opts.expectedCount + 1) return bad(`段数 ${bounds.length - 1} 与期望 ${opts.expectedCount} 不符`);
  const units = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const a = bounds[i], b = bounds[i + 1], dur = (b - a) / sampleRate;
    if (a < 0 || b > samples.length || dur < 0.08 || dur > 0.9) return bad(`第 ${i} 段边界无效或不在 80~900ms`);
    const u = unitFeatures({ takeId: opts.takeId, index: i, startSample: a, endSample: b, samples: samples.slice(a, b) }, sampleRate);
    if (u.ok === false) return u;
    if (!opts.boundaries && u.rmsDb < -55) return bad(`第 ${i} 段能量过低`);
    units.push(u);
  }
  return { ok: true, units, reason: null, code: null };
}
