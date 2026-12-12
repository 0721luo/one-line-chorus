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
 * 分量 1：频谱差异。
 * 逐音节比较"本人原声"与"合成后人声"的谱包络距离，取中位；再跨人平均。
 * 用中位而不是均值：个别音节被裁得很短时会算出离群值，均值会被它带偏。
 */
export function spectralComponent(perPerson) {
  const persons = perPerson.map((p) => {
    const dists = (p.syllableDistances ?? []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    if (!dists.length) return { id: p.id, name: p.name, median: null, n: 0 };
    return { id: p.id, name: p.name, median: +dists[dists.length >> 1].toFixed(3), n: dists.length };
  });
  const vals = persons.map((p) => p.median).filter((v) => v !== null);
  if (!vals.length) return { score: null, raw: null, detail: '没有可用的逐音节对比', persons };
  const raw = vals.reduce((a, b) => a + b, 0) / vals.length;
  // 经验标定：0.15 以下基本听不出是同一个人被改过；0.55 以上已经完全不像。
  return {
    score: toScore(raw, 0.15, 0.55),
    raw: +raw.toFixed(3),
    detail: `逐音节与本人原声的谱包络距离中位 ${raw.toFixed(2)}`,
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
    if (seq.length < 2) { detail.push({ id: p.id, name: p.name, inversions: 0, pairs: 0 }); continue; }
    let pairInv = 0, pairs = 0;
    for (let i = 0; i < seq.length; i += 1) {
      for (let j = i + 1; j < seq.length; j += 1) {
        if (seq[i] === seq[j]) continue;   // 同源重复不计
        pairs += 1;
        if (seq[i] > seq[j]) pairInv += 1;
      }
    }
    inv += pairInv; maxInv += pairs;
    detail.push({ id: p.id, name: p.name, inversions: pairInv, pairs });
  }
  if (maxInv === 0) {
    return { score: null, raw: null, missing: true, detail: '每人只用到一个源音节，逆序对无定义', persons: detail };
  }
  const raw = inv / maxInv;
  return {
    score: Math.round(SCALE * clamp01(raw)),
    raw: +raw.toFixed(3),
    missing: false,
    detail: `逆序对 ${inv} / 最大 ${maxInv}`,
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
export function contrastComponent(vocal, sampleRate, changePointsSec, windowSec = 0.08) {
  const vals = [];
  for (const t of changePointsSec) {
    const left = bandSpectrum(vocal, sampleRate, t - windowSec, t);
    const right = bandSpectrum(vocal, sampleRate, t, t + windowSec);
    const d = cosineDistance(left, right);
    if (d !== null && Number.isFinite(d)) vals.push(d);
  }
  if (!vals.length) return { score: null, raw: null, detail: '没有可用的换人点', n: 0 };
  vals.sort((a, b) => a - b);
  const raw = vals[vals.length >> 1];
  return {
    score: toScore(raw, 0.05, 0.45),
    raw: +raw.toFixed(3),
    detail: `换人点前后 ${Math.round(windowSec * 1000)}ms 谱包络余弦距离中位 ${raw.toFixed(2)}`,
    n: vals.length,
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
export function computeSifeng({ perPerson, vocal, sampleRate, changePointsSec, weights }) {
  const w = { spectral: 0.4, order: 0.3, contrast: 0.3, ...(weights ?? {}) };
  const spectral = spectralComponent(perPerson);
  const order = orderComponent(perPerson);
  const contrast = contrastComponent(vocal, sampleRate, changePointsSec ?? []);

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
