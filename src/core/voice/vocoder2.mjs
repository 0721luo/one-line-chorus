// 职责：Vocaloid 式源-滤波器重合成（v4）——清音/辅音段原样拷贝、浊音段重合成，谐波与噪声按源帧分解后分别标定。
// 依据：GPT-6.2 审计 P0-1（保留原始辅音，伸缩留给稳定元音，接缝 3–8ms 交叉淡化）与 P0-2（两路电平统一、噪声按源谱塑形）。
// 关键改动（相对 v3）：
//   1. 时间映射分段：连续清音段（voicedMask=0）1:1 原样拷贝，不重合成；全部时长伸缩由浊音段承担；
//      首段起音无条件保护（不设长度门槛），首段从样本 0 开始、末段到样本 N 结束，避免半个分析窗落在拷贝区外；
//   2. 帧内谐波/噪声分解：谐波功率取主瓣（±2 bin）之和减同范围噪声底，噪声支路在浊音帧按噪声底塑形、清音帧按真包络塑形；
//   3. 周期占比由谱结构实测（谐波主瓣超出噪声底 6dB 才计入），不再用清浊掩码——掩码在滑音与能量凹陷处会误判；
//   4. 支路增益按功率分配（gainV=√p·目标/RMS，gainN=√(1−p)·目标/RMS），不再用 w 与 1−w 线性相加（过渡帧会掉 3dB）；
//   5. 全局电平只用浊音段标定，避免压缩后的能量差把原样拷贝的辅音一起抬高；
//   6. 分析用 unit.analysisSamples（轻处理副本，可选），辅音回填始终用 unit.samples 原始波形。
// 帧中心对齐；3 点谐波平滑只在稳定浊音段生效。

import { fft } from './dsp.js';

// 分析窗的"基准"尺寸是按 22050Hz 定的：1024 点 ≈ 46ms，hop 为 1/4。
// 采样率变了必须等比缩放，否则会出现两个问题：
//   - 44.1kHz 下 1024 点只有 23ms，频率分辨率减半（倒谱包络的分辨率也跟着减半）；
//   - hop 不做缩放的��，同样时长的帧数是 22.05k 的 4 倍，渲染耗时直接翻两倍多。
// 这里沿用本文件已有的"模块级当前采样率"写法（见 sampleRateOf），
// 在 resynthesize2 入口按调用设置，函数内所有 FRAME/HOP 引用自动跟随。
const FRAME0 = 1024;
const HOP0 = 256;
const BASE_SR = 22050;
let FRAME = FRAME0;
let HOP = HOP0;

// 分析网格是**固定**的：analyze.mjs 的 framesOf 无论采样率多少都用 1024 点窗、256 点帧移，
// 所以 voicedMask / f0Frames / transientMask 的第 j 帧对应样本 [j*256, j*256+1024)，中心在 j*256+512。
// 合成网格（FRAME/HOP）现在会随采样率缩放，两者**不再相等**，索引必须换算。
// 不换算的后果：44.1k 下合成帧移是 512，而掩码/基频是按 256 排的，
// 等于只读了前半段的基频，而且位置整体错开一半——同一类"两端单位不一致"的坑。
const ANALYSIS_FRAME = 1024;
const ANALYSIS_HOP = 256;

/** 把"源样本中心位置"换算成分析数组的下标。`aFrame/aHop` 优先用单元自带的实际值。 */
function analysisIndex(centerSample, len, aFrame = ANALYSIS_FRAME, aHop = ANALYSIS_HOP) {
  if (!len) return 0;
  const j = Math.round((centerSample - aFrame / 2) / aHop);
  return Math.max(0, Math.min(len - 1, j));
}

/** 纯函数：给定采样率返回应使用的 {frame, hop}，不改变模块状态。 */
export function frameSizes(sampleRate) {
  const scale = sampleRate / BASE_SR;
  // 取 2 的幂，FFT 才高效；下限 512、上限 4096 防止极端采样率
  let f = FRAME0;
  while (f * 2 <= FRAME0 * scale * 1.5 && f < 4096) f *= 2;
  while (f > 512 && f / 2 >= FRAME0 * scale * 0.75) f /= 2;
  return { frame: f, hop: f >> 2 };
}

export function setFrameForRate(sampleRate) {
  const { frame, hop } = frameSizes(sampleRate);
  FRAME = frame;
  HOP = hop;
}
const TWO_PI = 2 * Math.PI;
const SEAM_FADE_SEC = 0.004;   // 接缝两侧各 4ms 交叉淡化（合计 8ms，落在 3–8ms 区间）
const MIN_COPY_SEC = 0.01;     // 句中清音段短于 10ms 的不拷贝（多为闭塞或抖动）；首段起音不受此限
const COPY_ENERGY_DB = -45;    // 能量低于整段 −45dB 的清音段视为静音尾巴，不拷贝
const STRETCH_MIN = 0.3, STRETCH_MAX = 12;
const LOW_CONFIDENCE_VOICED = 0.35;

/** 从 off 开始的 1024 点 Hann 窗幅度谱。 */
function frameMag(x, off, frame = FRAME) {
  const re = new Float64Array(frame), im = new Float64Array(frame);
  for (let i = 0; i < frame; i += 1) {
    const s = off + i >= 0 && off + i < x.length ? x[off + i] : 0;
    re[i] = s * (0.5 - 0.5 * Math.cos(TWO_PI * i / (frame - 1)));
  }
  fft(re, im, false);
  const mag = new Float64Array(frame / 2 + 1);
  for (let k = 0; k <= frame / 2; k += 1) mag[k] = Math.hypot(re[k], im[k]);
  return mag;
}

/** 真包络：以倒谱包络为初值，反复用 max(包络, 幅度谱) 抬升谐波峰后重新平滑。 */
function trueEnvelope(mag, order = 26, iters = 3) {
  let env = cepstralEnvelope(mag, order);
  for (let it = 0; it < iters; it += 1) {
    const lifted = new Float64Array(mag.length);
    for (let k = 0; k < mag.length; k += 1) lifted[k] = Math.max(env[k], mag[k]);
    env = cepstralEnvelope(lifted, order);
  }
  return env;
}

/**
 * 谐波包络：已知源 f0 时，只在谐波峰（±1 bin 取最大）上取幅度，
 * 再按频率插值成连续包络。
 *
 * 倒谱包络的两难：阶数低则过平滑（分辨不了 200Hz 宽的共振峰，实测第 2 字 1762Hz 处比参考低 25dB），
 * 阶数高则开始跟随谐波纹波（实测 40/60/80 阶反而更差）。
 * 我们只会在谐波位置采样包络，所以直接在谐波峰上取值最准确。
 */
function harmonicEnvelope(mag, srcF0) {
  const binHz = sampleRateOf(mag);
  const half = mag.length - 1;
  const pts = [];
  for (let h = 1; h * srcF0 < (half - 1) * binHz; h += 1) {
    const k0 = Math.round((h * srcF0) / binHz);
    let peak = 0;
    for (let j = Math.max(1, k0 - 1); j <= Math.min(half, k0 + 1); j += 1) if (mag[j] > peak) peak = mag[j];
    pts.push([k0, Math.max(peak, 1e-9)]);
  }
  const env = new Float64Array(mag.length);
  if (pts.length < 2) return env.fill(1e-9);
  let p = 0;
  for (let k = 0; k <= half; k += 1) {
    while (p < pts.length - 2 && k > pts[p + 1][0]) p += 1;
    const [kA, vA] = pts[p], [kB, vB] = pts[Math.min(pts.length - 1, p + 1)];
    if (k <= kA) { env[k] = vA; continue; }
    if (k >= kB) { env[k] = vB; continue; }
    const t = (k - kA) / (kB - kA || 1);
    // 对数域插值：包络在 dB 上更接近线性
    env[k] = Math.exp(Math.log(vA) * (1 - t) + Math.log(vB) * t);
  }
  return env;
}

/** 由 mag 长度反推 bin 宽度所需的采样率（模块内 FRAME 固定，采样率由调用方记录）。 */
let _sr = 22050;
function sampleRateOf() { return _sr; }
/** 倒谱平滑包络（线性幅度）。帧长从 mag 长度反推：mag 有 frame/2+1 个点。 */
function cepstralEnvelope(mag, order = 26) {
  const frame = (mag.length - 1) * 2;
  const half = frame / 2;
  const logMag = new Float64Array(frame);
  for (let k = 0; k <= half; k += 1) logMag[k] = Math.log(mag[k] + 1e-9);
  for (let k = half + 1; k < frame; k += 1) logMag[k] = logMag[frame - k];
  const re = Float64Array.from(logMag), im = new Float64Array(frame);
  fft(re, im, false);
  for (let q = order + 1; q < frame - order; q += 1) { re[q] = 0; im[q] = 0; }
  fft(re, im, true);
  const env = new Float64Array(half + 1);
  for (let k = 0; k <= half; k += 1) env[k] = Math.exp(Math.max(-30, Math.min(30, re[k])));
  return env;
}

const meanPow = (x, a = 0, b = x.length) => {
  let e = 0;
  for (let i = a; i < b; i += 1) e += x[i] * x[i];
  return e / Math.max(1, b - a);
};

/**
 * 把单元切成"连续清音 / 连续浊音"段。内部边界取首末帧的帧中心（voicedMask 是对整帧 1024 点做的判断）；
 * 但首段必须从样本 0 开始、末段必须到样本 N 结束——否则开头约 23ms（半个分析窗）落在拷贝区之外，
 * 短爆破正好丢在这里。
 *
 * 关键：掩码在**分析网格**上（analyze.mjs 固定 1024/256），而合成网格会随采样率缩放
 * （44.1kHz 时是 2048/512）。早先这里用合成的 HOP/FRAME 去解释分析网格，
 * 44.1kHz 下第 4 帧的边界本应在样本 1536，实际放到了 3072——整段清浊边界错位一倍，
 * 清音拷贝区会盖住浊音、或反过来（GPT 代码审查指出，见 task-log 第二十四节）。
 */
function classifyRuns(x, mask, aFrame = ANALYSIS_FRAME, aHop = ANALYSIS_HOP) {
  const n = mask ? mask.length : Math.ceil(x.length / aHop);
  const N = x.length, half = aFrame / 2;
  const runs = [];
  const at = (t) => (mask && mask[t] === 1 ? 1 : 0);
  const push = (f0, f1, voiced, first, last) => {
    const a = first ? 0 : Math.max(0, Math.min(N, f0 * aHop + half));
    const b = last ? N : Math.max(0, Math.min(N, f1 * aHop + half));
    if (b > a) runs.push({ start: a, end: b, voiced: voiced === 1, leading: first, trailing: last });
  };
  let start = 0, cur = at(0);
  for (let t = 1; t <= n; t += 1) {
    const v = t < n ? at(t) : -1;
    if (v !== cur) { push(start, t, cur, start === 0, t === n); start = t; cur = v; }
  }
  return runs;
}

/**
 * 生成输出时间轴：清音段 1:1 拷贝，浊音段统一伸缩。
 * 返回 { segs:[{copied,srcStart,srcEnd,outStart,outEnd}], copied:boolean, stretch }。
 */
function planTimeline(x, runs, length, sampleRate, allowCopy) {
  const N = x.length;
  const minCopy = Math.round(MIN_COPY_SEC * sampleRate);
  const total = meanPow(x);
  // 首段清音（起音）无条件保护长度：短爆破与弱起音都必须原样保留；
  // 其余清音段（句中辅音、韵尾）才用长度与能量门槛筛掉闭塞与静音尾巴。
  const enough = (r) => meanPow(x, r.start, r.end) >= total * 10 ** (COPY_ENERGY_DB / 10);
  const picked = allowCopy
    ? runs.filter((r) => !r.voiced && (r.leading ? enough(r) : (r.end - r.start >= minCopy && enough(r))))
    : [];
  const segs = [];
  let pos = 0;
  for (const r of picked) {
    if (r.start > pos) segs.push({ copied: false, srcStart: pos, srcEnd: r.start });
    segs.push({ copied: true, srcStart: r.start, srcEnd: r.end });
    pos = r.end;
  }
  if (pos < N) segs.push({ copied: false, srcStart: pos, srcEnd: N });
  if (!segs.length) segs.push({ copied: false, srcStart: 0, srcEnd: N });

  const copiedLen = segs.reduce((s, g) => s + (g.copied ? g.srcEnd - g.srcStart : 0), 0);
  const voicedSrc = N - copiedLen, voicedOut = length - copiedLen;
  const stretch = voicedSrc > 0 ? voicedOut / voicedSrc : 0;
  if (!(voicedSrc > 0) || !(voicedOut > 0) || stretch < STRETCH_MIN || stretch > STRETCH_MAX) {
    // 兜底：整段均匀伸缩（等价于 v3 行为），保证任何输入都有可用输出。
    return { segs: [{ copied: false, srcStart: 0, srcEnd: N, outStart: 0, outEnd: length }], copied: false, stretch: length / N };
  }
  // 浊音段按统一伸缩分配长度。
  //
  // 两个坑都踩过：
  //  1) "前几段各自四舍五入、最后一段吃掉全部误差"——前面向上取整累积后，
  //     最后一段会拿到**负**长度，出现 outStart > outEnd 的倒序区间；
  //  2) "先各自取整、再把差额全加到最长那段"——误差集中到一个段上，
  //     实测 196 个等长段里首段变成 196 个样本、其余各 100 个，局部时间轴被拉长一倍。
  // 现在用**累计边界取整**：每段长度 = round(累计理想边界) − 已分配，
  // 误差天然摊平到各段（每段与理想值最多差 1 个样本），总和自然等于 round(voicedOut)。
  const voicedSegs = segs.filter((g) => !g.copied);
  const nSegs = Math.max(1, voicedSegs.length);
  const targetOut = Math.max(nSegs, Math.round(voicedOut));
  const idealTotal = voicedSegs.reduce((s, g) => s + (g.srcEnd - g.srcStart), 0) * stretch;
  const scale = idealTotal > 0 ? targetOut / idealTotal : 1; // 保证总和精确等于 targetOut
  const raw = new Array(voicedSegs.length).fill(1);
  {
    let accIdeal = 0, accAssigned = 0;
    for (let i = 0; i < voicedSegs.length; i += 1) {
      accIdeal += (voicedSegs[i].srcEnd - voicedSegs[i].srcStart) * stretch * scale;
      const boundary = Math.round(accIdeal);
      const len = Math.max(1, boundary - accAssigned);
      raw[i] = len;
      accAssigned += len;
    }
  }
  // 兜底：段数太多、每段至少 1 个样本时总和可能超过 targetOut；这种情况把超出的部分
  // 从最长的段上扣回去（此时已经没有"每段更接近理想值"可言了）。
  let sum = raw.reduce((a, b) => a + b, 0);
  if (sum !== targetOut) {
    let guard = 0;
    while (sum > targetOut && guard < raw.length * 4) {
      let best = -1;
      for (let i = 0; i < raw.length; i += 1) if (raw[i] > 1 && (best < 0 || raw[i] > raw[best])) best = i;
      if (best < 0) break;
      raw[best] -= 1; sum -= 1; guard += 1;
    }
    while (sum < targetOut && guard < raw.length * 4 + Math.abs(targetOut - sum)) {
      let best = 0;
      for (let i = 1; i < raw.length; i += 1) if (raw[i] > raw[best]) best = i;
      raw[best] += 1; sum += 1; guard += 1;
    }
  }
  voicedSegs.forEach((g, i) => { g.outLen = raw[i]; });
  let out = 0;
  for (const g of segs) {
    g.outStart = out;
    g.outLen = g.copied ? g.srcEnd - g.srcStart : g.outLen;
    out += g.outLen;
    g.outEnd = out;
  }
  return { segs, copied: true, stretch };
}

/**
 * 输出样本 → 源样本。
 *
 * 浊音段的时间映射有三种情况：
 *  - 伸缩比在 [0.8, 1.2] 内：线性映射（正常的轻微变速）；
 *  - 需要拉长超过 1.2 倍：**不做整体变速**，而是头尾按自然速度播放，
 *    中间的稳定段循环延长（相当于歌手"拖长音"）。这样辅音与过渡不会被拉慢，
 *    听感上是一个延音而不是慢放；
 *  - 需要压缩超过 0.8 倍：只能整体压缩（会略微加快），由调用方在选音节时尽量避免。
 *
 * 拷贝段（辅音）始终 1:1，不参与任何变速。
 */
function voicedMapper(segs, length, N) {
  const plan = segs.map((g) => {
    if (g.copied) return null;
    const Ls = g.srcEnd - g.srcStart, Lo = g.outEnd - g.outStart;
    if (!(Ls > 0) || !(Lo > 0)) return null;
    const ratio = Lo / Ls;
    if (ratio >= 0.8 && ratio <= 1.2) return { mode: 'linear' };
    if (ratio > 1.2) {
      const head = Math.max(1, Math.round(Ls * 0.4));
      const tail = Math.max(1, Math.round(Ls * 0.3));
      if (head + tail >= Ls) return { mode: 'linear' };
      return { mode: 'sustain', head, tail, midSrcStart: g.srcStart + head, midLen: Ls - head - tail, midOut: Lo - head - tail };
    }
    return { mode: 'linear' };
  });
  return (n) => {
    const c = Math.max(0, Math.min(length - 1, n));
    for (let i = 0; i < segs.length; i += 1) {
      const g = segs[i];
      if (c < g.outEnd) {
        if (g.copied) return c < (g.outStart + g.outEnd) / 2 ? g.srcStart : g.srcEnd;
        const p = plan[i];
        const local = c - g.outStart;
        if (p && p.mode === 'sustain') {
          if (local < p.head) return g.srcStart + local;
          if (local >= p.head + p.midOut) return g.srcEnd - (g.outEnd - c);
          const m = local - p.head;
          return p.midSrcStart + (p.midLen > 0 ? (m % p.midLen) : 0);
        }
        const f = local / Math.max(1, g.outEnd - g.outStart);
        return Math.max(0, Math.min(N - 1, g.srcStart + f * (g.srcEnd - g.srcStart)));
      }
    }
    return segs[segs.length - 1].srcEnd;
  };
}

/**
 * 中值滤波求噪声底（功率）：窗长取一个谐波间距，并剔除谐波主瓣（±2 bin）覆盖的频点，
 * 否则强基频的裙边会把噪声底抬高，在谐波之间凭空填出一层宽带能量。
 */
function medianFloor(mag, width, harmonicMask, stride = 1) {
  const n = mag.length, out = new Float64Array(n), buf = new Float64Array(2 * width + 1);
  const half = width >> 1;
  // 噪声底是平滑量：每 stride 个 bin 精确算一次再线性插值即可。
  // 逐 bin 全算时每个 bin 都要对 ~width 个元素排序，实测占 aperiodic 分支耗时的绝大半——
  // 而噪声底本身在半谐波间距（十几个 bin）的尺度上才有意义，逐 bin 的精度用不上。
  const STRIDE = Math.max(1, stride);
  const anchor = [];
  for (let k = 0; k < n; k += STRIDE) {
    const a = Math.max(0, k - half), b = Math.min(n - 1, k + half);
    let m = 0, mAll = 0;
    for (let j = a; j <= b; j += 1) {
      buf[mAll++] = mag[j] * mag[j];
      if (!harmonicMask || !harmonicMask[j]) buf[m++] = mag[j] * mag[j];
    }
    if (m < 3) m = mAll;
    const view = buf.subarray(0, m);
    view.sort();
    anchor.push([k, m % 2 ? view[m >> 1] : 0.5 * (view[(m >> 1) - 1] + view[m >> 1])]);
  }
  for (let i = 0; i < anchor.length; i += 1) {
    const [k0, v0] = anchor[i];
    const nxt = anchor[i + 1];
    if (!nxt) { for (let k = k0; k < n; k += 1) out[k] = v0; break; }
    const [k1, v1] = nxt;
    for (let k = k0; k < k1; k += 1) out[k] = v0 + ((v1 - v0) * (k - k0)) / Math.max(1, k1 - k0);
  }
  return out;
}

/**
 * @param {object} unit 含 samples / f0Frames / voicedMask / transientMask；可选 analysisSamples（轻处理副本）
 * @param {number} targetHz 目标基频
 * @param {number} targetDurSec 目标时值
 * @param {number} sampleRate 采样率
 * @param {object} opts { cepOrder, vibratoCents, envMethod, copyConsonant, aperiodic }
 * @returns {{ok:true,signal:Float32Array,timeMap:Array,plan:object}|{ok:false,code:string,message:string}}
 */
export function resynthesize2(unit, targetHz, targetDurSec, sampleRate, opts = {}) {
  const x = unit?.samples, mask = unit?.voicedMask, f0Frames = unit?.f0Frames, transient = unit?.transientMask;
  if (!(x instanceof Float32Array) || !x.length) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '缺少波形' };
  // 分析窗按采样率缩放（见顶部 setFrameForRate 的说明）。必须在任何 FRAME/HOP 使用之前设置。
  if (Number.isFinite(sampleRate) && sampleRate > 0) setFrameForRate(sampleRate);
  // 至少要有两个分析帧，否则下面算出的 nSrc 会是 0/1，读 f0Guess 会拿到 undefined，
  // 进而把 NaN 带进噪声底、最后返回 ok:true 但输出全是非有限值
  // （实测 200 个样本的输入返回成功，其中 199 个输出是 NaN）。
  if (x.length < FRAME + HOP) {
    return { ok: false, code: 'PITCH_TRACK_FAILED', message: `波形过短（${x.length} 样本，至少需要 ${FRAME + HOP}）` };
  }
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '采样率非法' };
  if (!Number.isFinite(targetHz) || targetHz < 70 || targetHz > 1200) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '目标音高越界' };
  const srcDur = x.length / sampleRate;
  const stretch = targetDurSec / srcDur;
  // 唱歌时一个音节本来就要拖长（长音可达 2 拍）；上限放宽到 12，
  // 但仍拒绝极端值——那说明选错了音节，而不是该硬拉。
  const sMax = opts.maxStretch ?? 12;
  if (!(stretch >= 0.3 && stretch <= sMax)) return { ok: false, code: 'NO_FEASIBLE_MATCH', message: `时长比越界（${stretch.toFixed(2)}，允许 0.3~${sMax}）` };

  // 倒谱阶数决定包络分辨率（约 sr/order）。
  // 试过提到 60（分辨率 368Hz，谱包络形状距离在 formant.mjs 口径下从 0.596 降到 0.517），
  // 但它同时把 timbre.mjs 的"参考距离"从 5~10dB 推到 15~22dB，直接让 run-match 的
  // 14.0dB 音色门禁无候选可用。两个指标口径不同：timbre.mjs 是按谐波采样比对合成元音，
  // 对包络过度锐化（谐波填不满包络的峰谷）很敏感，而 formant.mjs 只看平滑包络本身。
  // 既有门禁是按 26 阶标定的，改阶数必须先重标定门禁——所以默认保持 26，
  // 需要更锐包络时用 opts.cepOrder 显式指定，并自行复核门禁。
  const cepOrder = opts.cepOrder ?? 26;
  const fineClampMax = opts.fineClampMax ?? 20;
  const vibDepthCents = opts.vibratoCents ?? 0;
  // 轻处理分析副本：f0 兜底、谱包络与支路电平都用它；辅音回填始终用原始波形。
  const xa = (unit?.analysisSamples instanceof Float32Array && unit.analysisSamples.length === x.length) ? unit.analysisSamples : x;
  // 低置信度（浊音帧占比过低）时减弱处理：不做真包络的 max 抬升，避免把噪声峰当成共振峰。
  const voicedFrac = mask ? mask.reduce((s, v) => s + v, 0) / Math.max(1, mask.length) : 1;
  const lowConfidence = voicedFrac < LOW_CONFIDENCE_VOICED;
  const allowCopy = opts.copyConsonant !== false;
  const aperiodic = opts.aperiodic !== false;
  const envMethod = lowConfidence ? 'plain' : opts.envMethod;
  const length = Math.round(targetDurSec * sampleRate);
  const frames = Math.ceil(length / HOP) + 2;
  const binHz = sampleRate / FRAME;
  const maxH = Math.min(160, Math.floor(Math.min(8000, sampleRate / 2) / targetHz));
  // 分析窗长优先用单元自带的实际值（analyze.mjs 现在按采样率缩放，44.1k 下是 2048/512）。
  const aFrame = unit?.frameSize ?? ANALYSIS_FRAME;
  const aHop = unit?.hopSize ?? ANALYSIS_HOP;
  const hann = Float64Array.from({ length: FRAME }, (_, i) => 0.5 - 0.5 * Math.cos(TWO_PI * i / (FRAME - 1)));

  // 时间轴：清音段 1:1 拷贝，浊音段统一伸缩。
  const runs = classifyRuns(x, mask, aFrame, aHop);
  const plan = planTimeline(x, runs, length, sampleRate, allowCopy);
  const segs = plan.segs;
  const mapSrc = voicedMapper(segs, length, x.length);

  // 逐输出帧：帧中心对齐到源帧中心；谐波幅度与噪声形状都来自同一源帧。
  // 周期占比 p 由谱结构实测（谐波主瓣超出噪声底 6dB 以上才计入），不再依赖清浊掩码——
  // 掩码在音高滑音、能量凹陷处会误判为清音，把本该是谐波的能量渲染成包络整形的宽带噪声。
  const nSrc = Math.floor(x.length / HOP);
  const f0Guess = new Float32Array(nSrc);
  {
    const nf = f0Frames ? f0Frames.length : 0;
    for (let i = 0; i < nSrc; i += 1) {
      // 合成帧 i 的中心在 i*HOP + HOP/2；换算到**分析**网格再读 f0。
      const j = analysisIndex(i * HOP + HOP / 2, nf, aFrame, aHop);
      const fv = nf ? f0Frames[j] : 0;
      f0Guess[i] = fv >= 70 && fv <= 1200 ? fv : 0;
    }
  }
  {
    // 逐帧 f0 若偏离单元中位超过三全音，几乎一定是倍频/次谐波误判（嘈杂素材上尤其常见）。
    // 取细结构时回落到中位，避免用错误的谐波位置去采样源谱；真实滑音的偏离是渐变的，不会触发。
    const voiced = Array.from(f0Guess).filter((v) => v > 0).sort((a, b) => a - b);
    const med = voiced.length ? voiced[voiced.length >> 1] : 0;
    if (med > 0) {
      for (let i = 0; i < nSrc; i += 1) {
        if (f0Guess[i] > 0 && Math.abs(12 * Math.log2(f0Guess[i] / med)) > 6.5) f0Guess[i] = med;
      }
    }
  }
  {
    // 没有有效 f0 的帧用最近的邻帧 f0 兜底（全无则用目标音高），只用于分析，不影响输出音高。
    let last = 0;
    for (let i = 0; i < nSrc; i += 1) { if (f0Guess[i] > 0) last = f0Guess[i]; else f0Guess[i] = last; }
    let next = 0;
    for (let i = nSrc - 1; i >= 0; i -= 1) { if (f0Guess[i] > 0) next = f0Guess[i]; else f0Guess[i] = next; }
    for (let i = 0; i < nSrc; i += 1) if (!(f0Guess[i] > 0)) f0Guess[i] = targetHz;
  }
  const amps = new Array(frames);
  const voicedW = new Float32Array(frames);
  const transW = new Uint8Array(frames);
  const srcRms = new Float32Array(frames);
  const noiseOf = new Array(frames);
  const periodic = new Float32Array(frames);
  for (let t = 0; t < frames; t += 1) {
    const outCenter = t * HOP + HOP / 2;
    const srcCenter = mapSrc(outCenter);
    const srcStart = Math.round(srcCenter - FRAME / 2);
    // `f0Guess[i]` 是按"该帧中心 = i*HOP + HOP/2"建的表（见上面的建表循环），
    // 所以按中心 srcCenter 反查时应当减**半个 HOP**，不是半个窗。
    // 早先减的是 FRAME/2（44.1kHz 下 1024），等于把基频往前读错 1.5 个 hop，
    // 谐波位置就和当前取谱窗对不上（GPT 代码审查指出）。
    const si = Math.max(0, Math.min(Math.round((srcCenter - HOP / 2) / HOP), nSrc - 1));
    // 掩码/瞬态数组在**分析网格**上（1024/256），不能用上面的合成帧索引 si，必须换算。
    const siA = analysisIndex(srcCenter, mask ? mask.length : (transient ? transient.length : 0), aFrame, aHop);
    const mag = frameMag(xa, srcStart);
    const srcF0 = f0Guess[si];
  // 是否只用包络赋值（丢掉源谐波的细结构）。
  // 默认按变调方向自动选：**降调用纯包络、升调和恒等保留细结构**。
  // 理由：目标第 h 号谐波落在 h·targetHz，而细结构取的是源第 h 号（h·srcF0）。
  // 降调时后者在两倍频率上，相当于把高频粗糙度搬到低频——实测这一条是降调代价的主因
  // （0.418→0.312）；升调时方向相反，细结构反而略有帮助（0.296→0.314 若丢掉）。
  // opts.pureEnvelope 可强制覆盖：true=总是纯包络，false=总是保留细结构。
  // 是否只用包络赋值（丢掉源谐波细结构）。按**整条单元**的中位 f0 一次性决定，
  // 不要逐帧判断：逐帧判会让同一条里一半帧切换、一半不切换，合成反而更差
  // （实测 ratio=0.8 处逐帧判 0.300→0.349，整条判 0.299）。
  // 依据：降调时目标第 h 号谐波落在 h·targetHz，而细结构取的是源第 h 号（h·srcF0）——
  // 源那边在**更高**的频率上，等于把高频粗糙度搬到低频。实测：
  // ratio 0.5: 0.418→0.312、0.667: 0.345→0.299；0.8 与升调、恒等基本不变。
  // 没有有效中位数时**不要**回退到逐帧 `srcF0`——那会把上面刚避开的帧间切换又引回来
  // （GPT 代码审查指出）。这里用 0，效果是"不启用降调优化"、保持旧行为，且单元内恒定。
  const unitF0 = (unit && unit.f0Median > 0) ? unit.f0Median : 0;
  const pureEnvelope = opts.pureEnvelope === undefined
    ? (unitF0 > 0 && targetHz < unitF0 * (opts.pureEnvBelow ?? 0.92))
    : opts.pureEnvelope === true;
  // 连续衰减细结构权重时的特征频率宽度（Hz）。默认 600。
  // 这是 GPT 建议的"更本质的判据"，实测比原来的整条二选一全面更好：
  //   恒等 0.281→0.266、×1.25 0.296→0.254、×1.5 0.316→0.297、×2.0 0.296→0.280，降调持平。
  // 机制：第 h 号谐波的频率错位是 Δf = h·|targetHz − srcF0|，错位越大越不该信任源谐波的细结构；
  // 它天然随谐波号增大而衰减，对升降调也对称。设 0 可关闭（退回按变调方向整条二选一）。
  const fineBlendHz = Number(opts.fineBlendHz ?? 600) || 0;
    // 倒谱阶数按**源基频**自适应（默认关闭，opts.adaptiveOrder=true 才启用）。
    // 原理：包络分辨率上限受谐波间距约束，阶数不能高到把单条谐波当成包络
    // （GPT 审查给的经验界 Q ≲ fs/(2·f0_src)，这里留余量取 fs/(2.5·f0)）。
    // 但实测有害：formant.mjs 口径几乎不变（0.238→0.234），
    // 而 spectral-check 的第 7 字 HNR 从 33.57dB 掉到 24.84dB（下限 25）——
    // 包络变锐之后谐波支路压不住噪声。所以默认保持固定 26 阶。
    const frameOrder = opts.adaptiveOrder !== true
      ? cepOrder
      : Math.max(20, Math.min(64, Math.round(sampleRate / (2.5 * Math.max(80, srcF0)))));
    const env = envMethod === 'plain' ? cepstralEnvelope(mag, frameOrder)
      : envMethod === 'harmonic' ? harmonicEnvelope(mag, srcF0)
        // max-lift 迭代次数必须保留 3：虽然包络距离在 1/2/3 次下完全一致，
        // 但降到 1 次会让 check-onset 的 Y3（元音段单字最大偏差 9.59dB > 6）失败——
        // 迭代次数影响的是瞬态/谐波细节，只看平滑包络是看不出来的。
        : trueEnvelope(mag, frameOrder, opts.envIters ?? 3);
    const a = new Float32Array(maxH + 1);
    let noiseShape = env, p = 1;
    if (aperiodic) {
      // 谐波/噪声分解：窗长取一个谐波间距，剔除谐波主瓣后取中值作为噪声底。
      const width = Math.max(7, Math.min(64, Math.round(srcF0 / binHz)));
      const srcMaxH = Math.min(mag.length - 2, Math.floor(Math.min(8000, sampleRate / 2) / srcF0));
      const harmonicMask = new Uint8Array(mag.length);
      for (let h = 1; h <= srcMaxH; h += 1) {
        const k0 = Math.round((h * srcF0) / binHz);
        for (let j = Math.max(0, k0 - 2); j <= Math.min(mag.length - 1, k0 + 2); j += 1) harmonicMask[j] = 1;
      }
      const floor = medianFloor(mag, width, harmonicMask, opts.medianStride ?? 4);
      // 谐波功率取主瓣（±lobeHalf bin）之和再减去同范围的噪声底：只取峰值 bin 会漏掉 Hann 主瓣
      // 其余 bin 的能量（低估约 6dB），进而把周期占比算低、噪声支路算高。
      const lobeHalf = Math.max(1, Math.min(2, (width >> 1) - 1));
      const lobeAt = (k0) => {
        let lobe = 0, base = 0;
        for (let j = Math.max(1, k0 - lobeHalf); j <= Math.min(mag.length - 1, k0 + lobeHalf); j += 1) {
          lobe += mag[j] * mag[j]; base += floor[j];
        }
        return { lobe, base, power: Math.max(0, lobe - base) };
      };
      let eHarm = 0, eNoise = 0;
      // 指数分布（高斯噪声的每 bin 功率）的中值是均值的 ln2 倍，乘回去才是无偏的噪声总功率。
      for (let k = 1; k < mag.length; k += 1) eNoise += floor[k];
      eNoise /= Math.LN2;
      for (let h = 1; h <= srcMaxH; h += 1) {
        const k0 = Math.min(mag.length - 2, Math.max(1, Math.round((h * srcF0) / binHz)));
        const { lobe, base, power } = lobeAt(k0);
        // 6dB 门限：纯噪声的主瓣只比中值底高 3dB 左右，不会被误判成谐波。
        if (lobe > 4 * base) eHarm += power;
      }
      p = eHarm + eNoise > 0 ? eHarm / (eHarm + eNoise) : 0;
      noiseShape = new Float64Array(mag.length);
      for (let k = 0; k < mag.length; k += 1) noiseShape[k] = Math.sqrt(floor[k]);
      for (let h = 1; h <= maxH; h += 1) {
        const outK = Math.min(env.length - 1, Math.round((h * targetHz) / binHz));
        const k0 = Math.min(mag.length - 2, Math.max(1, Math.round((h * srcF0) / binHz)));
        const { lobe, base, power } = lobeAt(k0);
        // 源里这一号谐波不存在（主瓣没超过噪声底 6dB）就不合成：否则会用噪声的随机幅度
        // 生成一批逐帧抖动的"伪谐波"，等效于给谐波支路加幅度调制，把 HNR 拉低。
        if (!(lobe > 4 * base)) { a[h] = 0; continue; }
        const peak = Math.sqrt(power);
        const srcEnv = env[Math.min(env.length - 1, k0)] + 1e-9;
        // fine 是"谐波峰 / 真包络"之比；真包络在窄谐波峰处会低于峰本身，所以上限放宽到 40dB。
        // 注意：目标谐波 h 的位置是 h·targetHz，而这里取的是**源**第 h 号谐波（h·srcF0）的细结构。
        // 两者在变调时并不对应：降调时源第 h 号在 h·targetHz 的**两倍**频率上，
        // 相当于把高频的粗糙度搬到低频（实测降八度 0.418 vs 升八度 0.296，损失全在 2kHz 以上）。
        // `pureEnvelope` 关掉这一项、只用包络赋幅（WORLD 的做法），用来验证这个推断。
        // `fineBlendHz` 是更连续的版本（GPT 建议）：按该号谐波的**频率错位量**
        // `Δf = h·|targetHz − srcF0|` 连续衰减细结构的权重，而不是整条二选一。
        // 错位越大越不信任源谐波的细结构——这对升降调是对称的，且天然随谐波号增大而衰减。
        let fine = Math.min(fineClampMax, Math.max(0.001, peak / srcEnv));
        if (pureEnvelope) fine = 1;
        else if (fineBlendHz > 0) {
          const df = h * Math.abs(targetHz - srcF0);
          const w = Math.max(0, 1 - df / fineBlendHz);
          fine = 1 + w * (fine - 1);
        }
        a[h] = env[outK] * fine;
      }
    } else {
      for (let h = 1; h <= maxH; h += 1) {
        const outK = Math.min(env.length - 1, Math.round((h * targetHz) / binHz));
        const srcK = Math.min(mag.length - 1, Math.round((h * srcF0) / binHz));
        const srcEnv = env[Math.min(env.length - 1, srcK)] + 1e-9;
        const fine = pureEnvelope ? 1 : Math.min(fineClampMax, Math.max(0.001, mag[srcK] / srcEnv));
        a[h] = env[outK] * fine;
      }
      p = 1;
    }
    let e = 0;
    for (let i = 0; i < FRAME; i += 1) { const v = xa[srcStart + i] || 0; e += v * v; }
    srcRms[t] = Math.sqrt(e / FRAME);
    voicedW[t] = mask ? (mask[siA] === 1 ? 1 : 0) : 1;
    transW[t] = transient ? (transient[siA] === 1 ? 1 : 0) : 0;
    periodic[t] = p;
    amps[t] = a;
    noiseOf[t] = noiseShape;
  }

  // 平滑只在"连续三帧都是稳定浊音且无瞬态"时生效。
  {
    const orig = amps.map((a) => Float32Array.from(a));
    for (let t = 1; t + 1 < frames; t += 1) {
      if (!(voicedW[t - 1] && voicedW[t] && voicedW[t + 1])) continue;
      if (transW[t - 1] || transW[t] || transW[t + 1]) continue;
      const a = amps[t], p = orig[t - 1], q = orig[t + 1];
      for (let h = 1; h <= maxH; h += 1) a[h] = 0.25 * p[h] + 0.5 * a[h] + 0.25 * q[h];
    }
  }

  // 周期占比逐帧实测后直接作为功率分配权重（帧间 75% 重叠，本身已足够平滑）；
  // 清浊掩码只用于"是否允许 3 点谐波平滑"的判断，不再参与电平分配。
  const smoothP = new Float32Array(frames);
  for (let t = 0; t < frames; t += 1) smoothP[t] = Math.min(1, Math.max(0, periodic[t]));

  // 支路 1：谐波（逐样本连续相位）
  const H = new Float32Array(length);
  for (let n = 0; n < length; n += 1) {
    const ft = n / HOP;
    const t0 = Math.min(frames - 1, Math.floor(ft));
    const fr = ft - t0;
    const a0 = amps[t0], a1 = amps[Math.min(frames - 1, t0 + 1)];
    const vib = n / sampleRate;
    const f0 = targetHz * 2 ** ((vibDepthCents * Math.sin(TWO_PI * 5.5 * vib)) / 1200);
    const st = (TWO_PI * f0) / sampleRate;
    let s = 0;
    for (let h = 1; h <= maxH; h += 1) {
      const A = a0[h] * (1 - fr) + a1[h] * fr;
      if (A > 1e-6) s += A * Math.sin(h * st * n);
    }
    H[n] = s;
  }

  // 支路 2：噪声（浊音帧按噪声底塑形、清音帧按真包络塑形，逐帧 IFFT + 重叠相加）
  const N = new Float32Array(length);
  const norm = new Float32Array(length);
  let seed = 987654321;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  for (let t = 0; t < frames; t += 1) {
    const pos = t * HOP;
    if (pos >= length) break;
    const re = new Float64Array(FRAME), im = new Float64Array(FRAME);
    const shape = noiseOf[t];
    for (let k = 1; k < FRAME / 2; k += 1) {
      const mag = shape[Math.min(shape.length - 1, k)];
      const ph = rand() * TWO_PI;
      re[k] = mag * Math.cos(ph); im[k] = mag * Math.sin(ph);
      re[FRAME - k] = re[k]; im[FRAME - k] = -im[k];
    }
    fft(re, im, true);
    for (let i = 0; i < FRAME; i += 1) {
      const d = pos + i;
      if (d < 0 || d >= length) continue;
      N[d] += re[i] * hann[i];
      norm[d] += hann[i];
    }
  }
  for (let i = 0; i < length; i += 1) N[i] = norm[i] > 1e-6 ? N[i] / norm[i] : 0;

  // 支路电平标定：目标为源帧 RMS，按周期占比做功率分配（两路功率之和恒等于目标功率）。
  const frameRms = (buf, t) => {
    const a = Math.max(0, t * HOP), b = Math.min(length, a + HOP);
    if (b <= a) return 0;
    let e = 0;
    for (let i = a; i < b; i += 1) e += buf[i] * buf[i];
    return Math.sqrt(e / (b - a));
  };
  const gainV = new Float32Array(frames), gainN = new Float32Array(frames);
  // 噪声支路配平系数（默认 1 = 忠实重建）。
  // sqrt(1-p) 是按源谱的"谐波/噪声"分解算出来的气声比例，乘 1 才和源的气声能量一致。
  // 扫过 0.7 / 0.85 / 1 / 1.15 / 1.3：谱包络距离几乎不动（0.319~0.321），
  // 但 HNR 单调变化（0.7 比 1 高 0.8dB）。也就是说"调低噪声"能美化 HNR，
  // 那是指标口径的偏好、不是保真度提高，所以默认保持 1；需要时用 opts.noiseScale 显式指定。
  const noiseScale = opts.noiseScale ?? 1;
  for (let t = 0; t < frames; t += 1) {
    const target = srcRms[t];
    const p = smoothP[t];
    const rv = frameRms(H, t), rn = frameRms(N, t);
    gainV[t] = rv > 1e-6 ? (Math.sqrt(p) * target) / rv : 0;
    gainN[t] = rn > 1e-6 ? (Math.sqrt(1 - p) * target * noiseScale) / rn : 0;
  }
  const y = new Float32Array(length);
  for (let n = 0; n < length; n += 1) {
    const ft = n / HOP;
    const t0 = Math.min(frames - 1, Math.floor(ft));
    const fr = ft - t0;
    const gv = gainV[t0] * (1 - fr) + gainV[Math.min(frames - 1, t0 + 1)] * fr;
    const gn = gainN[t0] * (1 - fr) + gainN[Math.min(frames - 1, t0 + 1)] * fr;
    y[n] = gv * H[n] + gn * N[n];
  }

  // 清音段：1:1 原样拷贝（用原始波形），接缝两侧各 4ms 线性交叉淡化。
  const fade = Math.max(1, Math.round(SEAM_FADE_SEC * sampleRate));
  let copiedSamples = 0;
  if (plan.copied) {
    for (const g of segs) {
      if (!g.copied) continue;
      const a = g.outStart, b = g.outEnd;
      for (let n = Math.max(0, a - fade); n < Math.min(length, b + fade); n += 1) {
        const srcPos = g.srcStart + (n - a);
        if (srcPos < 0 || srcPos >= x.length) continue;
        const w = n < a ? (n - (a - fade)) / fade : n >= b ? 1 - (n - b + 1) / fade : 1;
        if (w <= 0) continue;
        y[n] = w * x[srcPos] + (1 - w) * y[n];
        if (w === 1) copiedSamples += 1;
      }
    }
  }

  // 全局电平标定只比较浊音段（拷贝段不参与），避免压缩后的能量差抬高辅音。
  {
    let srcE = 0, srcN = 0, outE = 0, outN = 0;
    for (const g of segs) {
      if (g.copied) continue;
      srcE += meanPow(xa, g.srcStart, g.srcEnd) * (g.srcEnd - g.srcStart);
      srcN += g.srcEnd - g.srcStart;
      outE += meanPow(y, g.outStart, g.outEnd) * (g.outEnd - g.outStart);
      outN += g.outEnd - g.outStart;
    }
    if (outN > 0 && srcN > 0 && outE > 1e-12) {
      const g = Math.sqrt((srcE / srcN) / (outE / outN));
      for (let i = 0; i < length; i += 1) y[i] *= g;
    }
  }

  const fadeIn = Math.max(1, Math.round(0.005 * sampleRate));
  const fadeOut = Math.max(1, Math.round(0.015 * sampleRate));
  for (let i = 0; i < fadeIn && i < length; i += 1) y[i] *= i / fadeIn;
  for (let i = 0; i < fadeOut && i < length; i += 1) y[length - 1 - i] *= i / fadeOut;
  return {
    ok: true, signal: y,
    timeMap: segs.map((g) => ({ outStart: g.outStart, outEnd: g.outEnd, srcStart: g.srcStart, srcEnd: g.srcEnd, copied: !!g.copied })),
    plan: { copied: plan.copied, stretch: plan.stretch, copiedSamples, runs: runs.length, lowConfidence, voicedFrac },
  };
}
