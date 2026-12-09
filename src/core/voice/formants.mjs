// 职责：LPC 分析——多阶预测系数、包络响应、共振峰峰位。用于合成包络（贴共振峰）与验证（比 F1~F3）。
// 决策：不按单阶下结论；多阶（12/16/20）取中位并报离散度，峰位不可辨识时返回 null。

/** 自相关 + Levinson-Durbin，返回 [1, a1..ap]。 */
export function lpcFromSignal(x, order) {
  const n = x.length;
  const r = new Float64Array(order + 1);
  for (let lag = 0; lag <= order; lag += 1) {
    let s = 0;
    for (let i = 0; i + lag < n; i += 1) s += x[i] * x[i + lag];
    r[lag] = s;
  }
  if (r[0] <= 1e-12) return null;
  const a = new Float64Array(order + 1);
  a[0] = 1;
  let e = r[0];
  for (let i = 1; i <= order; i += 1) {
    let acc = r[i];
    for (let j = 1; j < i; j += 1) acc += a[j] * r[i - j];
    const k = -acc / e;
    const prev = Float64Array.from(a);
    for (let j = 1; j < i; j += 1) a[j] = prev[j] + k * prev[i - j];
    a[i] = k;
    e *= 1 - k * k;
    if (!Number.isFinite(e) || e <= 1e-12) break;
  }
  return a;
}

/** LPC 幅度响应 |1/A(e^jw)| 在给定频率上的值。 */
export function lpcResponse(a, sr, freqs) {
  return freqs.map((f) => {
    const w = (2 * Math.PI * f) / sr;
    let re = 0, im = 0;
    for (let k = 0; k < a.length; k += 1) {
      re += a[k] * Math.cos(-k * w);
      im += a[k] * Math.sin(-k * w);
    }
    return 1 / Math.max(1e-9, Math.hypot(re, im));
  });
}

/** 包络峰（共振峰候选）：0~min(5000, sr/2) 内的局部极大，按幅度排序取前 N。 */
export function peakFreqs(a, sr, maxN = 3) {
  const limit = Math.min(5000, sr / 2);
  const freqs = [];
  for (let f = 90; f < limit; f += 10) freqs.push(f);
  const resp = lpcResponse(a, sr, freqs);
  const peaks = [];
  for (let i = 2; i + 2 < resp.length; i += 1) {
    if (resp[i] > resp[i - 1] && resp[i] >= resp[i + 1]) peaks.push({ f: freqs[i], v: resp[i] });
  }
  peaks.sort((p, q) => q.v - p.v);
  return peaks.slice(0, maxN).map((p) => p.f).sort((x, y) => x - y);
}

/** 多阶共振峰：各阶前 3 峰取中位，返回 { f: [F1,F2,F3], spread: 相对离散度 } 或 null。 */
export function formantSummary(frames, sr, orders = [12, 16, 20]) {
  const per = [];
  for (const order of orders) {
    for (const frame of frames) {
      const a = lpcFromSignal(frame, order);
      if (!a) continue;
      const peaks = peakFreqs(a, sr, 3);
      if (peaks.length === 3) per.push(peaks);
    }
  }
  if (per.length < 3) return null;
  const f = [0, 1, 2].map((i) => {
    const arr = per.map((p) => p[i]).sort((x, y) => x - y);
    return arr[arr.length >> 1];
  });
  const spread = [0, 1, 2].map((i) => {
    const arr = per.map((p) => p[i]);
    const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
    const sd = Math.sqrt(arr.reduce((s, v) => s + (v - mean) ** 2, 0) / arr.length);
    return sd / mean;
  });
  return { f, spread };
}

/** 把信号切成 30ms 帧（不重叠），供 LPC 使用。 */
export function framesOf(x, frame = 660) {
  const out = [];
  for (let off = 0; off + frame <= x.length; off += frame) out.push(x.subarray(off, off + frame));
  return out;
}
