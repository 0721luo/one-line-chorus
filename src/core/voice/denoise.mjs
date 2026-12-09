// 职责：嘈杂环境的前端处理——噪声门（noise gate）。按 20ms 包络判断语音/非语音，
// 非语音段平滑压低（不碰语音），用于"嘈杂人声 → 合成"的链路测试。
// 说明：这是工程上稳妥的第一步；频谱减法的实验（见 README 记录）在 0~5dB SNR 下没有提升 SI-SDR。

/**
 * @param {Float32Array} x
 * @param {number} sampleRate
 * @param {object} opts { frameSec, floorDb, threshDb, smoothSec }
 * @returns {{ok:boolean, signal?:Float32Array, stats?:object, code?:string, message?:string}}
 */
export function denoise(x, sampleRate, opts = {}) {
  if (!(x instanceof Float32Array) || !x.length) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '缺少波形' };
  if (!Number.isFinite(sampleRate) || sampleRate < 2400) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '采样率无效' };
  const frameSec = opts.frameSec ?? 0.02;
  const floorDb = opts.floorDb ?? -24;    // 非语音段的衰减量
  const threshDb = opts.threshDb ?? 10;   // 高于噪声底多少 dB 视为语音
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
  // 平滑增益（避免阶梯）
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
  const voiced = smooth.reduce((s, v) => s + (v > 0.5 ? 1 : 0), 0) / frames;
  return { ok: true, signal: y, stats: { noiseRms: noise, threshold: thresh, voicedRatio: voiced, attenuationDb: floorDb } };
}
