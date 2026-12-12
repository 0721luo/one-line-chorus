// 职责：司凤值——给"多人轮流发声重唱出来的这首歌"打一个猎奇分。
//
// **量纲：千分制（0–1000）**。用户明确要求不用百分制；容忍度高，便于现场拉开差距。
//
// 三个分量的定义来自产品（用户原话），这里负责把它们变成可算、可解释的数：
//   1. spectral  声音原频谱和新频谱的区别 —— 每个人被"改成旋律"之后，离他自己的声音有多远
//   2. order     切开词语后重排顺序的顺序数 —— 逆序对数（用户确认口径）
//   3. contrast  新歌的频谱演变平滑度 —— 换人点前后音色差多少（不平滑=对比强=猎奇）
//
// 一条硬原则：**司凤值不能奖励"难听"**。所以质量门禁（音准/音色/爆音/响度）与司凤值完全独立，
// 门禁不过时司凤值照给，但 UI 标"质量异常"且不参与任何排名。这是 Astra 审出来的关键点。

import { frameWiseEnvelopeDelta, longTermLogSpectrum, ltasDistance } from './formant.mjs';
import { fft, nextPow2 } from './voice/dsp.js';

const clamp01 = (x) => Math.max(0, Math.min(1, x));

/** 线性映射到 0–1000；超出范围按端点截断。 */
export const SCALE = 1000;
const toScore = (v, lo, hi) => Math.round(SCALE * clamp01((v - lo) / Math.max(1e-9, hi - lo)));

/**
 * 分量 1：频谱差异（**以原曲为基准**）。
 *
 * 用户要求"原曲测试后司凤值应该为 0"，所以这里不能拿"用户自己的音节"当参照物——
 * 那样只要合成器有失真，原唱输入也会被算成"被改了"。
 * 正确口径：在**每个音符的时间窗**上，比较"成品人声"与"原曲人声"的谱包络。
 * 原唱输入时两者几乎重合 → 距离≈0 → 0 分；用户换个嗓子唱 → 距离大 → 高分。
 *
 * @param {Float32Array} vocal    成品人声（合成结果）
 * @param {Float32Array} original 原曲人声干声
 * @param {Array} windows         [{startSec, durSec}] 每个音符的时间窗
 */
export function spectralVsOriginal(vocal, original, sampleRate, windows, windowSec = 0.16) {
  const n = Math.min(vocal?.length ?? 0, original?.length ?? 0);
  if (!n || !windows?.length) return { score: null, raw: null, detail: '缺少原曲人声或时间窗' };
  const dists = [];
  for (const w of windows) {
    const mid = w.startSec + w.durSec / 2;
    const from = Math.max(0, Math.floor((mid - windowSec / 2) * sampleRate));
    const to = Math.min(n, Math.floor((mid + windowSec / 2) * sampleRate));
    if (to - from < sampleRate * 0.06) continue;
    const a = bandSpectrum(vocal, sampleRate, from / sampleRate, to / sampleRate);
    const b = bandSpectrum(original, sampleRate, from / sampleRate, to / sampleRate);
    const d = cosineDistance(a, b);
    if (d !== null && Number.isFinite(d)) dists.push(d);
  }
  if (!dists.length) return { score: null, raw: null, detail: '没有可比较的时间窗' };
  dists.sort((x, y) => x - y);
  const med = dists[dists.length >> 1];
  // 中位数对"个别音符偏得很厉害"几乎不敏感：一半音符原地不动、另一半彻底走形，
  // 中位可能只有 0.1，听感却已经很怪。所以口径里同时给出 RMS（保留大偏差），
  // 取两者较大的一个作为最终距离——既不放过离群，也不被个别噪声帧带跑。
  const rms = Math.sqrt(dists.reduce((a, d) => a + d * d, 0) / dists.length);
  const effective = Math.max(med, rms * 0.85);
  // 重合成本身会带来约 0.02–0.05 的底噪（变调/伸缩的谱包络重塑），减掉它才谈得上"0 分"。
  const excess = Math.max(0, effective - 0.05);
  return {
    score: Math.round(SCALE * clamp01((excess / 0.40) ** 0.7)),
    raw: +excess.toFixed(3),
    median: +med.toFixed(3),
    rms: +rms.toFixed(3),
    detail: `成品与原曲的谱包络距离：中位 ${med.toFixed(2)}、均方根 ${rms.toFixed(2)}（取 ${effective.toFixed(2)}，扣底噪 0.05 → ${excess.toFixed(2)}）`,
    n: dists.length,
  };
}

/**
 * 分量 1（备用口径）：逐音节"本人原声 vs 合成后"的距离，减去本次的重合成底噪。
 * 保留给没有原曲人声的曲子（例如用户上传的伴奏）。
 */
export function spectralComponent(perPerson) {
  const persons = perPerson.map((p) => {
    const dists = (p.syllableDistances ?? []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    if (!dists.length) return { id: p.id, name: p.name, median: null, n: 0 };
    return { id: p.id, name: p.name, median: +dists[dists.length >> 1].toFixed(3), n: dists.length };
  });
  const pooled = (perPerson ?? [])
    .flatMap((p) => (p.syllableDistances ?? []).filter((v) => Number.isFinite(v)))
    .sort((a, b) => a - b);
  if (!pooled.length) return { score: null, raw: null, detail: '没有可用的逐音节对比', persons };

  const at = (q) => pooled[Math.min(pooled.length - 1, Math.floor(pooled.length * q))];
  const p10 = at(0.1);
  const p50 = at(0.5);
  const p90 = at(0.9);
  const excess = Math.max(0, p50 - p10);

  // 映射区间经过实测标定：0（原曲输入）→0，0.25 左右（明显被改）→约 600，0.45 以上接近满分。
  // 用 0.7 次幂把中段拉开，避免大家都挤在 500–600（用户要求"差异增大"）。
  const score = Math.round(SCALE * clamp01((excess / 0.45) ** 0.7));

  return {
    score,
    raw: +excess.toFixed(3),
    baseline: +p10.toFixed(3),
    p50: +p50.toFixed(3),
    p90: +p90.toFixed(3),
    detail: `离开原声的幅度 ${excess.toFixed(2)}（p50 ${p50.toFixed(2)} − 重合成底噪 ${p10.toFixed(2)}）`,
    persons,
  };
}

/**
 * 分量 2：顺序数 = 逆序对数 / 最大逆序对数。
 *
 * 口径（用户确认）：对每个人，把他自己的**语音音节顺序**与**落到时间轴上的先后顺序**对比，
 * 数出逆序对。一个人说 8 个字、被填到 8 个位置，如果映射是保序的，逆序对 = 0；
 * 被拆散、片段回环、前后调换时，逆序对上升。
 *
 * Astra 要求：**同一源音节被重复使用时不计数**（那不是"重排"，是复用），
 * 且分母为 0（每人只用 1 个音节）时该项缺失、权重按比例重分。
 */
export function orderComponent(perPerson) {
  const detail = [];
  let inv = 0, maxInv = 0;
  for (const p of perPerson) {
    const seq = (p.slots ?? []).map((s) => s.sourceKey ?? s.sourceIndex);
    if (seq.length < 2) { detail.push({ id: p.id, name: p.name, inversions: 0, pairs: 0, sameSourcePairs: 0 }); continue; }
    let pairInv = 0, pairs = 0, sameSourcePairs = 0;
    for (let i = 0; i < seq.length; i += 1) {
      for (let j = i + 1; j < seq.length; j += 1) {
        // 同源重复**既不算逆序也不算正序**：分子分母同步排除，并单独计数。
        // 分母若只按总对数算，重复用同一段音节就能通过"稀释分母"操纵分数
        // （M4 评审指出这是可被利用的口径漏洞）。
        if (seq[i] === seq[j]) { sameSourcePairs += 1; continue; }
        pairs += 1;
        if (seq[i] > seq[j]) pairInv += 1;
      }
    }
    inv += pairInv; maxInv += pairs;
    detail.push({ id: p.id, name: p.name, inversions: pairInv, pairs, sameSourcePairs });
  }
  if (maxInv === 0) {
    return { score: null, raw: null, missing: true, detail: '每人只用到一个源音节，逆序对无定义', persons: detail };
  }
  const raw = inv / maxInv;
  // 覆盖率 = 可用音对 / 全部音对。覆盖率低说明这个人大量重复用同一段音节，
  // 逆序对结论不稳，UI 应提示"这一位唱得太单调"。
  const allPairs = detail.reduce((a, d) => a + d.pairs + d.sameSourcePairs, 0);
  const pairCoverage = allPairs > 0 ? +(maxInv / allPairs).toFixed(3) : 1;
  return {
    score: Math.round(SCALE * clamp01(raw)),
    raw: +raw.toFixed(3),
    pairCoverage,
    missing: false,
    detail: `逆序对 ${inv} / 最大 ${maxInv}（可用音对覆盖 ${(pairCoverage * 100).toFixed(0)}%）`,
    persons: detail,
  };
}

/** 取 [a,b) 的归一化对数谱（500Hz–5kHz，1/3 倍频程块）。 */
function bandSpectrum(x, sampleRate, from, to) {
  const a = Math.max(0, Math.floor(from * sampleRate)), b = Math.min(x.length, Math.floor(to * sampleRate));
  if (b - a < 256) return null;
  const N = Math.min(4096, nextPow2(b - a));
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < N; i += 1) {
    const v = x[a + i] ?? 0;
    re[i] = v * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
  }
  fft(re, im, false);
  const out = [];
  for (let fc = 500; fc <= 5000; fc *= 2 ** (1 / 3)) {
    const lo = fc / 2 ** (1 / 6), hi = fc * 2 ** (1 / 6);
    let e = 0;
    for (let k = 1; k < N / 2; k += 1) {
      const hz = (k * sampleRate) / N;
      if (hz >= lo && hz < hi) e += re[k] * re[k] + im[k] * im[k];
    }
    out.push(Math.log10(Math.max(e, 1e-12)));
  }
  return out;
}

const cosineDistance = (a, b) => {
  if (!a || !b || a.length !== b.length) return null;
  const ma = a.reduce((s, v) => s + v, 0) / a.length, mb = b.reduce((s, v) => s + v, 0) / b.length;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] - ma, y = b[i] - mb;
    dot += x * y; na += x * x; nb += y * y;
  }
  if (na <= 0 || nb <= 0) return null;
  return 1 - dot / Math.sqrt(na * nb);
};

/**
 * 分量 3：对比度（原"平滑度"）。
 *
 * Astra 的建议：不要用全曲谱通量（会被节奏、鼓点带偏），而是**只量换人点**——
 * 换人前后各 80ms 的有效人声，算归一化谱包络的余弦距离，取中位。
 * 距离越大 = 换人越突兀 = 越猎奇；越小 = 像同一个人唱完的。
 */
export function contrastComponent(vocal, sampleRate, changePointsSec, windowSec = 0.08, samePersonPointsSec = []) {
  const at = (t) => {
    const left = bandSpectrum(vocal, sampleRate, t - windowSec, t);
    const right = bandSpectrum(vocal, sampleRate, t, t + windowSec);
    const d = cosineDistance(left, right);
    return d !== null && Number.isFinite(d) ? d : null;
  };
  const median = (arr) => {
    if (!arr.length) return null;
    const a = [...arr].sort((x, y) => x - y);
    return a[a.length >> 1];
  };
  // 换人点
  const switchPts = changePointsSec
    .map((t) => ({ t, d: at(t) }))
    .filter((x) => x.d !== null);
  if (!switchPts.length) return { score: null, raw: null, detail: '没有可用的换人点', n: 0 };
  // 换人点太少时不给结论：2 个点也能算出"中位"，但完全没有统计意义，
  // 而且很容易顶到满分（实测 3 人只有 2 处换人、配对超出 0.50 就打到 1000）。
  // 少于 3 处一律判为不可靠，让权重按比例重分给另外两项。
  // 3 人唱 4 句时结构上就只有 2 处换人，判空会让这一项永远拿不到分。
  // 折中：仍然给分，但标 lowConfidence，UI 必须显示"低置信"，避免把一个 2 点中位当结论。
  const lowConfidence = switchPts.length < 3;
  if (switchPts.length < 2) {
    return {
      score: null, raw: null, missing: true,
      switchMedian: null, intraMedian: null, pairedPairs: 0,
      detail: `换人点仅 ${switchPts.length} 处，无法计算对比度`,
      n: switchPts.length,
    };
  }

  // **对照基线**：同一个人内部相邻音节的同一个度量。
  // 只看换人点会把"这个人自己越唱越怪"漏掉，也会把"音节内容差异"误当成换人对比。
  // M4 要求用**配对差值的中位**（C = median(d_switch − d_within)），
  // 而不是"两个中位相减"——后者在两组点数不等时会被分布形状带偏。
  const intraPts = (samePersonPointsSec ?? [])
    .map((t) => ({ t, d: at(t) }))
    .filter((x) => x.d !== null);
  const medianOf = (arr) => median(arr);

  let diffs = [];
  if (intraPts.length) {
    for (const sp of switchPts) {
      // 配最近的一处同人边界（时间上最接近，最可比）
      let best = null, bestDt = Infinity;
      for (const ip of intraPts) {
        const dt = Math.abs(ip.t - sp.t);
        if (dt < bestDt) { bestDt = dt; best = ip; }
      }
      if (best) diffs.push(sp.d - best.d);
    }
  }
  const switchVals = switchPts.map((x) => x.d);
  const intraVals = intraPts.map((x) => x.d);
  const switchMed = medianOf(switchVals);
  const intraMed = medianOf(intraVals);
  // 基线兜底：同人边界一个都没有时（3 人各唱一整句很常见），用**全部边界的中位**当基线。
  // 否则"换人 0.60"会被当成纯增益直接打满——实测原曲输入（三人同一嗓子）就这样拿了 1000 分。
  const allBoundary = medianOf([...switchVals, ...intraVals]);
  const baseline = intraMed ?? allBoundary ?? 0;
  const excess = diffs.length ? medianOf(diffs) : Math.max(0, switchMed - baseline);
  return {
    score: toScore(excess, 0.05, 0.35),
    raw: +excess.toFixed(3),
    switchMedian: switchMed === null ? null : +switchMed.toFixed(3),
    pairedPairs: diffs.length,
    intraMedian: intraMed === null ? null : +intraMed.toFixed(3),
    detail: intraMed === null
      ? `换人 ${switchMed.toFixed(2)} vs 全部边界 ${baseline.toFixed(2)}，超出 ${excess.toFixed(2)}`
      : `换人 ${switchMed.toFixed(2)} vs 同人 ${intraMed.toFixed(2)}，配对超出中位 ${excess.toFixed(2)}（${diffs.length} 对）`,
    n: switchVals.length,
    baselineN: intraVals.length,
    lowConfidence,
  };
}

/**
 * 合成司凤值。
 * @param {object} p
 * @param {Array} p.perPerson 每人的逐音节距离与槽位
 * @param {Float32Array} p.vocal 成品人声总线
 * @param {number} p.sampleRate
 * @param {number[]} p.changePointsSec 换人时刻（秒）
 * @param {object} p.weights 默认 0.4/0.3/0.3
 */
export function computeSifeng({ perPerson, vocal, sampleRate, changePointsSec, samePersonPointsSec, weights, originalVocal, windows }) {
  const w = { spectral: 0.4, order: 0.3, contrast: 0.3, ...(weights ?? {}) };
  // 首选"相对原曲"的口径（原曲输入必得 0）；没有原曲人声时退回"相对本人原声"的旧口径。
  const spectral = (originalVocal && windows?.length)
    ? spectralVsOriginal(vocal, originalVocal, sampleRate, windows)
    : { ...spectralComponent(perPerson), fallbackBasis: 'self' };
  const order = orderComponent(perPerson);
  const contrast = contrastComponent(vocal, sampleRate, changePointsSec ?? [], 0.08, samePersonPointsSec ?? []);

  // 缺失分量按比例重分权重（Astra：分母为 0 时该项缺失并重分权重）
  const parts = [['spectral', spectral], ['order', order], ['contrast', contrast]];
  const present = parts.filter(([, c]) => c.score !== null);
  const missingComponents = parts.filter(([, c]) => c.score === null).map(([k]) => k);
  let total = null;
  const normalized = {};
  if (present.length) {
    const sumW = present.reduce((s, [k]) => s + w[k], 0) || 1;
    total = 0;
    for (const [k, c] of present) {
      const wk = w[k] / sumW;
      normalized[k] = +wk.toFixed(3);
      total += wk * c.score;
    }
    total = Math.round(total * 10) / 10;
  }

  return {
    total,
    components: {
      spectral: { ...spectral, weight: normalized.spectral ?? null },
      order: { ...order, weight: normalized.order ?? null },
      contrast: { ...contrast, weight: normalized.contrast ?? null },
    },
    weights: normalized,
    missingComponents,
    // 可解释的一句话：给 UI 用，避免评委看不懂三个数是干嘛的
    explain: '频谱差异＝把每个人改得离自己原声多远；顺序数＝切词后被打乱的程度；对比度＝换人时音色跳得多明显。',
  };
}
