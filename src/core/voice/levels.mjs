// 职责：人声与伴奏叠加时的电平处理。
//
// 硬约束：**伴奏一个样本都不能动**（这是"只换人声"的前提）。
// 所以这里只产出"给人声的逐样本增益"，绝不修改伴奏，也不做任何整体归一化
// （整体归一化会连伴奏一起缩放，落盘的伴奏就不再是分离得到的那一份）。

/**
 * 按局部余量给人声做平滑限幅，返回逐样本增益（≤1）。
 *
 * 为什么不能用全曲单值增益：取所有样本里最紧的余量，整首歌共用一个值。
 * 只要伴奏在某一处已经接近满幅（实测第二首伴奏峰值 0.9939 > 上限 0.98），
 * 那个值就是 0，于是整首人声被乘成 0——成品只剩伴奏，报告却还写着 136/136 已填入。
 *
 * 也不能"叠加后过载就整体降人声"：峰值样本常被伴奏主导，
 * 把 g = 0.95/pk 作用到人声上，新峰值仍然会超过 1（0.99 + 0.02×0.94 = 1.009）。
 *
 * @param {Float32Array} accomp 伴奏（只读，不会被修改）
 * @param {Float32Array} vocal 人声
 * @param {number} sampleRate 采样率
 * @param {number} limit 叠加后的目标峰值上限
 * @param {number} windowMs 前瞻窗口（求滑动最小值）
 * @returns {Float32Array} 逐样本增益
 */
export function safeVocalGain(accomp, vocal, sampleRate, limit = 0.98, windowMs = 30) {
  const n = Math.min(accomp.length, vocal.length);
  const raw = new Float32Array(n).fill(1);
  for (let i = 0; i < n; i += 1) {
    const v = vocal[i];
    if (v === 0) continue;
    const bound = v > 0 ? (limit - accomp[i]) / v : (-limit - accomp[i]) / v;
    raw[i] = bound >= 1 ? 1 : Math.max(0, bound);
  }
  // 前瞻：样本 i 取 [i, i+win] 上的最小值。这样增益在峰值**到达之前**就开始下降，
  // 而不是在峰值那一点突然掉下去（后者本身会在增益曲线上造出一个台阶）。
  // 终点仍然受约束：i 处的 raw[i] 一定包含在窗口里，所以峰值一定被限住。
  const win = Math.max(1, Math.round((windowMs / 1000) * sampleRate));
  const out = new Float32Array(n);
  const dq = new Int32Array(n); // 单调队列求滑动最小值，O(n)
  {
    let head = 0, tail = 0;
    for (let i = n - 1; i >= 0; i -= 1) {
      while (head < tail && raw[dq[tail - 1]] >= raw[i]) tail -= 1;
      dq[tail++] = i;
      const from = i + win;
      while (head < tail && dq[head] > from) head += 1;
      out[i] = raw[dq[head]];
    }
  }
  const rel = Math.exp(-1 / Math.max(1, (15 / 1000) * sampleRate)); // 15ms 恢复
  const g = new Float32Array(n);
  let cur = 1;
  for (let i = 0; i < n; i += 1) {
    const t = out[i];
    cur = t < cur ? t : t + (cur - t) * rel;
    g[i] = Math.min(1, cur);
  }
  return g;
}

/** 全曲单值安全增益：只用于报告展示与诊断，**不要**拿它做混音（见上面的说明）。 */
export function maxSafeGain(accomp, vocal, limit = 0.98) {
  let g = 1;
  const n = Math.min(accomp.length, vocal.length);
  for (let i = 0; i < n; i += 1) {
    const v = vocal[i];
    if (v === 0) continue;
    const bound = v > 0 ? (limit - accomp[i]) / v : (-limit - accomp[i]) / v;
    if (bound < g) g = bound;
    if (g <= 0) return 0;
  }
  return Math.max(0, Math.min(1, g));
}
