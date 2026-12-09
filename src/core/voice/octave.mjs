// 职责：基频的八度消歧——YIN 在高次谐波强时会锁到 2×f0，在弱基频时会锁到 f0/2。
// 判据：候选 c 的**奇次谐波是否存在**。因为 2c 的谐波是 c 的偶次谐波，
// 所以"c 的奇次谐波"就是 c 相对 2c 的独有证据：存在 → c 是真基频；不存在 → c 只是次谐波。
// 依据：第 3 轮 Y1 实测——第 2 字输出谱在 392Hz 处 47.7dB、196Hz 处 −13.6dB（差 61dB），
// 但 YIN 有 29% 的帧报 2×target、另有帧报 target/2。

const DEFAULT = { maxHz: 4200, floorRatio: 4, minF0: 60, maxF0: 1300, scoreRatio: 0.85 };

/** 局部噪声底：取 [k−W, k+W] 内、排除 ±G bin 后的中位幅度。 */
function localFloor(mag, k, W = 18, G = 3) {
  const vals = [];
  for (let j = Math.max(1, k - W); j <= Math.min(mag.length - 1, k + W); j += 1) {
    if (Math.abs(j - k) <= G) continue;
    vals.push(mag[j]);
  }
  if (!vals.length) return 0;
  vals.sort((a, b) => a - b);
  return vals[vals.length >> 1];
}

/**
 * 候选 c 的奇次谐波存在度：统计奇次谐波里幅度 ≥ floorRatio × 局部噪声底 的个数。
 * 要求**至少 2 个**（低频只有 1 个可用时要求 1 个）——单个奇次谐波容易被低频噪声或
 * 相邻强谐波的泄漏冒充，两个同时存在才足以证明 c 是真基频。
 * @returns {{count:number, available:number}}
 */
function oddPresence(mag, binHz, c, maxHz, floorRatio) {
  let count = 0, available = 0;
  for (let h = 1; h * c <= maxHz; h += 2) {
    const k = Math.round((h * c) / binHz);
    if (k <= 1 || k >= mag.length - 1) continue;
    available += 1;
    if (mag[k] >= floorRatio * localFloor(mag, k)) count += 1;
  }
  return { count, available };
}

/** 谐波和得分（低次谐波权重高），用于在"都没有奇次证据"时兜底。 */
function harmonicScore(mag, binHz, f, maxHz) {
  let s = 0;
  for (let h = 1; h * f <= maxHz; h += 1) {
    const k = (h * f) / binHz;
    const k0 = Math.floor(k), fr = k - k0;
    const a = k0 >= 0 && k0 < mag.length ? mag[k0] : 0;
    const b = k0 + 1 < mag.length ? mag[k0 + 1] : 0;
    s += (a * (1 - fr) + b * fr) / Math.sqrt(h);
  }
  return s;
}

/**
 * 在候选 {f/2, f, 2f} 中选出最可能的基频。
 * 规则：从低到高，取**第一个**奇次谐波存在度达标的候选（真基频优先于其倍频）；
 * 若都不达标，退回谐波和得分最高者。
 * 不纳入 f/4：低频处局部噪声底估计不稳，f/4 的奇次谐波容易与真实谐波混淆。
 *
 * @param {Float64Array|Float32Array} mag 单帧幅度谱（到 Nyquist）
 * @param {number} binHz 每 bin 的 Hz
 * @param {number} f 原始估计（Hz）
 * @param {object} opts { maxHz, floorRatio, minF0, maxF0 }
 * @returns {number} 消歧后的 f（Hz）
 */
export function resolveOctave(mag, binHz, f, opts = {}) {
  const { maxHz, floorRatio, minF0, maxF0, scoreRatio } = { ...DEFAULT, ...opts };
  if (!(f > 0) || !mag || !mag.length || !(binHz > 0)) return f;
  const cands = [...new Set([f / 2, f, f * 2])]
    .filter((c) => c >= minF0 && c <= maxF0)
    .sort((a, b) => a - b);
  if (cands.length < 2) return f;

  const scores = new Map(cands.map((c) => [c, harmonicScore(mag, binHz, c, maxHz)]));
  const baseScore = scores.get(f) ?? 0;
  for (const c of cands) {
    const { count, available } = oddPresence(mag, binHz, c, maxHz, floorRatio);
    const need = available >= 2 ? 2 : 1;
    if (count < need) continue;
    // 往下降八度必须"降得起"：真基频的谐波和不会明显低于原估计
    // （它的谐波集合包含原估计的全部谐波，外加奇次谐波）。
    // 低能量尾帧上噪声会让 f/2 的奇次谐波偶然过线，这条守卫把这类误降挡掉。
    if (c < f && baseScore > 0 && scores.get(c) < scoreRatio * baseScore) continue;
    return c;
  }
  let best = f, bestScore = -Infinity;
  for (const c of cands) {
    const s = scores.get(c);
    if (s > bestScore) { bestScore = s; best = c; }
  }
  return best;
}

/**
 * 对整段逐帧 f0 做八度消歧（就地修改并返回）。
 * @param {Float32Array} f0Frames 逐帧 f0（0 表示清音/无效）
 * @param {Float32Array} x 波形
 * @param {number} sampleRate
 * @param {object} opts { frame, hop, ...resolveOctaveOpts }
 */
export function resolveOctaveTrack(f0Frames, x, sampleRate, opts = {}) {
  const frame = opts.frame ?? 1024, hop = opts.hop ?? 256;
  if (!f0Frames || !x) return f0Frames;
  const binHz = sampleRate / frame;
  const maxBin = Math.min(frame / 2, Math.ceil((opts.maxHz ?? DEFAULT.maxHz) / binHz));
  const mag = new Float64Array(frame / 2 + 1);
  for (let t = 0; t < f0Frames.length; t += 1) {
    const f = f0Frames[t];
    if (!(f > 0)) continue;
    const off = t * hop;
    if (off + frame > x.length) break;
    const re = new Float64Array(frame), im = new Float64Array(frame);
    for (let i = 0; i < frame; i += 1) re[i] = x[off + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frame - 1)));
    // 只算到 maxBin 的直接 DFT（frame=1024、maxBin≈195，代价可接受）
    for (let k = 0; k <= maxBin; k += 1) {
      let r = 0, m = 0;
      const w = (2 * Math.PI * k) / frame;
      for (let i = 0; i < frame; i += 1) { const s = re[i]; r += s * Math.cos(w * i); m -= s * Math.sin(w * i); }
      mag[k] = Math.hypot(r, m);
    }
    f0Frames[t] = resolveOctave(mag, binHz, f, opts);
  }
  return f0Frames;
}
