// 职责：人声与伴奏叠加时的电平处理。
//
// 硬约束：**伴奏一个样本都不能动**（这是"只换人声"的前提）。
// 所以这里只产出"给人声的逐样本增益"，绝不修改伴奏，也不做任何整体归一化
// （整体归一化会连伴奏一起缩放，落盘的伴奏就不再是分离得到的那一份）。

/**
 * 按局部余量给人声做平滑限幅，返回逐样本增益（≤1），长度与 `vocal` 一致。
 *
 * 为什么不能用全曲单值增益：取所有样本里最紧的余量，整首歌共用一个值。
 * 只要伴奏在某一处已经接近满幅（实测第二首伴奏峰值 0.9939 > 上限 0.98），
 * 那个值就是 0，于是整首人声被乘成 0——成品只剩伴奏，报告却还写着 136/136 已填入。
 *
 * 也不能"叠加后过载就整体降人声"：峰值样本常被伴奏主导，
 * 把 g = 0.95/pk 作用到人声上，新峰值仍然会超过 1（0.99 + 0.02×0.94 = 1.009）。
 *
 * 三个边界（都是实测踩出来的，见 task-log 第二十四节）：
 *  1. `vocal` 里只要有一个 NaN，`bound` 就是 NaN，滑动最小值的单调队列会被它污染，
 *     整条增益曲线变成 NaN，最终整首人声变 NaN。这里把非有限值当 0 处理。
 *  2. 伴奏比人声短时，尾段没有余量信息；原来直接把增益数组截短，
 *     调用方按 `gainCurve.length` 循环，尾段人声就完全不受限。这里补齐到人声长度。
 *  3. **伴奏峰值本身就超过 `limit` 时**，整个"伴奏超过 limit"的区间余量都是负的，
 *     人声会被长期压成 0（听感上就是人声整段消失）。既然伴奏一个样本都不能动，
 *     这种曲子上 `limit` 本来就达不成，所以把有效上限抬到 `max(limit, 伴奏峰值)`，
 *     只在"伴奏自己就顶到它自己的峰值"那几个样本上才压人声。
 *
 * @param {Float32Array} accomp 伴奏（只读，不会被修改）
 * @param {Float32Array} vocal 人声
 * @param {number} sampleRate 采样率
 * @param {number} limit 叠加后的目标峰值上限
 * @param {number} windowMs 前瞻窗口（求滑动最小值）
 * @returns {Float32Array} 逐样本增益，长度 = `vocal.length`
 */
export function safeVocalGain(accomp, vocal, sampleRate, limit = 0.98, windowMs = 30, opts = {}) {
  const total = vocal.length;
  if (!total) return new Float32Array(0);
  const n = Math.min(accomp.length, total);
  // 伴奏比自己短时，多出来的尾段按"伴奏为 0"处理（即不限制人声）。
  // 伴奏峰值超上限时，把有效上限抬到伴奏峰值——否则人声会被整段压没。
  let accompPeak = 0;
  for (let i = 0; i < n; i += 1) {
    const a = accomp[i];
    if (Number.isFinite(a) && Math.abs(a) > accompPeak) accompPeak = Math.abs(a);
  }
  const effLimit = Math.max(limit, accompPeak);
  // 人声总线自己的 PCM 余量：成品按 PCM16 落盘，|vocal| 超过 1.0 的样本会被编码削顶，
  // 于是落盘的 `-vocal.wav` 与 `-accomp.wav` 相加不再等于 `成品.wav`
  // （实测第二首 29 个样本、最大差 0.0923，位于 86.11 秒）。
  // 只减不增的线性缩放不会让 `a+g·v` 反过来超限：对 g∈[0,1] 有 |a+g·v| ≤ max(|a|, |a+v|)。
  const vocalPeakLimit = Number.isFinite(opts.vocalPeakLimit) ? opts.vocalPeakLimit : 0.999;

  const raw = new Float32Array(total).fill(1);
  for (let i = 0; i < total; i += 1) {
    const v = vocal[i];
    if (!Number.isFinite(v) || v === 0) continue; // NaN/Inf 当静音，避免污染整条曲线
    const a = i < n && Number.isFinite(accomp[i]) ? accomp[i] : 0;
    const bound = v > 0 ? (effLimit - a) / v : (-effLimit - a) / v;
    // 再叠一条"人声自身峰值"上界，取两者更小的那个（同一条增益曲线，同样做前瞻平滑）
    const selfBound = vocalPeakLimit / Math.abs(v);
    const b = Math.min(bound, selfBound);
    raw[i] = b >= 1 ? 1 : Math.max(0, b);
  }

  // 前瞻：样本 i 取 [i, i+win] 上的最小值。这样增益在峰值**到达之前**就开始下降，
  // 而不是在峰值那一点突然掉下去（后者本身会在增益曲线上造出一个台阶）。
  // 终点仍然受约束：i 处的 raw[i] 一定包含在窗口里，所以峰值一定被限住。
  const win = Math.max(1, Math.round((windowMs / 1000) * sampleRate));
  const out = new Float32Array(total);
  const dq = new Int32Array(total); // 单调队列求滑动最小值，O(n)
  {
    let head = 0, tail = 0;
    for (let i = total - 1; i >= 0; i -= 1) {
      while (head < tail && raw[dq[tail - 1]] >= raw[i]) tail -= 1;
      dq[tail++] = i;
      const from = i + win;
      while (head < tail && dq[head] > from) head += 1;
      out[i] = raw[dq[head]];
    }
  }
  const rel = Math.exp(-1 / Math.max(1, (15 / 1000) * sampleRate)); // 15ms 恢复
  const g = new Float32Array(total);
  let cur = 1;
  for (let i = 0; i < total; i += 1) {
    const t = out[i];
    const tt = Number.isFinite(t) ? t : 1;
    cur = tt < cur ? tt : tt + (cur - tt) * rel;
    g[i] = Math.min(1, cur);
  }
  return g;
}

/** 全曲单值安全增益：只用于报告展示与诊断，**不要**拿它做混音（见上面的说明）。 */
export function maxSafeGain(accomp, vocal, limit = 0.98) {
  let g = 1;
  const n = Math.min(accomp.length, vocal.length);
  let accompPeak = 0;
  for (let i = 0; i < n; i += 1) {
    const a = accomp[i];
    if (Number.isFinite(a) && Math.abs(a) > accompPeak) accompPeak = Math.abs(a);
  }
  const effLimit = Math.max(limit, accompPeak);
  for (let i = 0; i < n; i += 1) {
    const v = vocal[i];
    if (!Number.isFinite(v) || v === 0) continue;
    const a = Number.isFinite(accomp[i]) ? accomp[i] : 0;
    const bound = v > 0 ? (effLimit - a) / v : (-effLimit - a) / v;
    if (bound < g) g = bound;
    if (g <= 0) return 0;
  }
  return Math.max(0, Math.min(1, g));
}
