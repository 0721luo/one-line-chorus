// 职责：人声/伴奏音量比的统一口径——run-song（定目标）、fill-notes（闭环修正）、audit-song（验收）共用同一份实现。
//
// 为什么不能用全段 RMS：整首歌的人声是稀疏的，全段 RMS 被静音稀释；用"峰值 1% 作门限"也不稳，
// 干声里只要有一个尖峰，门限就被抬高、活跃段全被排除（实测第三首的人声干声因此被算成 −40dB、
// 与人声干声"能不能听见"完全脱节）。这里改成逐 50ms 帧算比、再取活跃帧中位：
// 既不被静音稀释，也不受单点尖峰影响。
//
// 口径固定为：
//   1. 50ms 帧、不重叠；
//   2. 活跃帧 = 人声帧 RMS ≥ 自身 P95 × 1%（相对门限，与绝对电平无关）；
//   3. 比例 = median(20log10(RMS人声 / RMS伴奏))，单位 dB；
//   4. 同时给出人声占混音能量比与 P95 电平，用于判断"这首到底有没有原唱"。

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const dB = (v) => 20 * Math.log10(Math.max(v, 1e-12));

/**
 * @returns {{ratioDb:number|null, frames:number, vocalShare:number, vocalP95Dbfs:number|null}}
 *   ratioDb 为 null 表示没有可用的人声活跃帧（无原唱/全静音）。
 */
export function frameRatioDb(vocal, accomp, sampleRate = 44100, opts = {}) {
  const frameSec = opts.frameSec ?? 0.05;
  const N = Math.max(1, Math.round(frameSec * sampleRate));
  const n = Math.min(vocal.length, accomp.length);
  const rv = [], ra = [];
  for (let off = 0; off + N <= n; off += N) {
    let ev = 0, ea = 0;
    for (let i = 0; i < N; i += 1) { const v = vocal[off + i], a = accomp[off + i]; ev += v * v; ea += a * a; }
    rv.push(Math.sqrt(ev / N)); ra.push(Math.sqrt(ea / N));
  }
  if (!rv.length) return { ratioDb: null, frames: 0, vocalShare: 0, vocalP95Dbfs: null };
  const sorted = [...rv].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? sorted.at(-1) ?? 0;
  const thr = Math.max(1e-6, p95 * 0.01);
  const per = [];
  let sv = 0, sa = 0;
  for (let i = 0; i < rv.length; i += 1) {
    sv += rv[i] ** 2; sa += ra[i] ** 2;
    if (rv[i] >= thr) per.push(dB(rv[i]) - dB(Math.max(ra[i], 1e-9)));
  }
  per.sort((a, b) => a - b);
  return {
    ratioDb: per.length ? per[per.length >> 1] : null,
    frames: per.length,
    vocalShare: sv + sa > 0 ? sv / (sv + sa) : 0,
    vocalP95Dbfs: p95 > 0 ? dB(p95) : null,
  };
}

/** 把"当前比例"搬到"目标比例"所需的线性增益（≤0 时为衰减）。 */
export function gainForRatio(targetDb, currentDb) {
  if (!Number.isFinite(targetDb) || !Number.isFinite(currentDb)) return 1;
  return 10 ** clamp((targetDb - currentDb) / 20, -4, 4); // ±24dB 的修正上限，防止口径异常时把整轨放大/压没
}

/**
 * 判断原曲是否"真的有原唱"。
 * 依据：第三首的干声人声只占混音能量 0.00%、50ms 帧 P95 为 −63dBFS，那 190 个音符是从分离残留里扒的。
 * 判据同时看"占比"和"绝对电平"：只看占比会把很轻的真唱误判，只看电平会被压缩过的素材骗。
 */
export function hasReliableOriginalVocal(stats) {
  if (!stats || stats.ratioDb === null) return false;
  const shareOk = stats.vocalShare >= (stats.minShare ?? 0.001);          // ≥0.1% 能量
  const levelOk = stats.vocalP95Dbfs !== null && stats.vocalP95Dbfs >= -50; // P95 ≥ −50dBFS
  return shareOk && levelOk;
}
