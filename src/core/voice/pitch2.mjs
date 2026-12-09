// 职责：抗次谐波的基频估计——用于"变形后复核"这类基频可能偏弱的场合。
// 原理：归一化自相关的峰在 T、2T、4T 上都会出现；取"最小且足够强"的峰作为周期，避免锁到次谐波。

const DEFAULT = { minF0: 70, maxF0: 1200, frame: 1024, hop: 512, strongRatio: 0.9 };

/** @returns {number} 中位基频（Hz），无有效帧返回 0。 */
export function estimateF0ByPeriod(x, sampleRate, opts = {}) {
  const { minF0, maxF0, frame, hop, strongRatio } = { ...DEFAULT, ...opts };
  if (!(x instanceof Float32Array) || !x.length) return 0;
  const minLag = Math.max(2, Math.round(sampleRate / maxF0));
  const maxLag = Math.min(frame - 2, Math.round(sampleRate / minF0));
  const found = [];
  for (let off = 0; off + frame <= x.length; off += hop) {
    let energy = 0;
    for (let i = 0; i < frame; i += 1) energy += x[off + i] ** 2;
    if (energy / frame < 1e-6) continue;
    const r = new Float64Array(maxLag + 1);
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let num = 0, ea = 0, eb = 0;
      for (let i = 0; i + lag < frame; i += 1) {
        const a = x[off + i], b = x[off + i + lag];
        num += a * b; ea += a * a; eb += b * b;
      }
      r[lag] = num / Math.sqrt(ea * eb + 1e-30);
    }
    let maxR = 0;
    for (let lag = minLag; lag <= maxLag; lag += 1) if (r[lag] > maxR) maxR = r[lag];
    if (maxR < 0.5) continue;
    // 取"最小且足够强"的局部峰：先缩小到 maxR 的 strongRatio 以上
    let bestLag = 0;
    for (let lag = minLag + 1; lag < maxLag; lag += 1) {
      if (r[lag] >= strongRatio * maxR && r[lag] >= r[lag - 1] && r[lag] >= r[lag + 1]) { bestLag = lag; break; }
    }
    if (!bestLag) {
      for (let lag = minLag; lag <= maxLag; lag += 1) if (r[lag] === maxR) { bestLag = lag; break; }
    }
    if (bestLag) found.push(sampleRate / bestLag);
  }
  if (!found.length) return 0;
  found.sort((a, b) => a - b);
  return found[found.length >> 1];
}
