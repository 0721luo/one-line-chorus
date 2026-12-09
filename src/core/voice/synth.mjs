// 职责：测试素材与"独立参考"共用的加法合成器。真值来自参数（共振峰、噪声比），不来自任何估计器。
// 这样 spectral-check 用同一函数生成参考时，比较的是"输出 vs 由已知真值定义的理想信号"，不是自证。

/** 生成一个元音音节。formants: [[F, BW, gain], ...]；formantScale 模拟不同声道。 */
export function synthVowel({ f0, durSec, formants, formantScale = 1, noise = 0.015, sr = 22050 }) {
  const n = Math.round(durSec * sr);
  const out = new Float32Array(n);
  const H = Math.min(48, Math.floor(4200 / f0));
  const amps = [];
  for (let h = 1; h <= H; h += 1) {
    const f = h * f0;
    let a = 0;
    for (const [F, BW, g] of formants) {
      const Fc = F * formantScale;
      a += g * Math.exp(-0.5 * ((f - Fc) / BW) ** 2);
    }
    amps.push(a / h ** 0.7);
  }
  const norm = Math.max(...amps, 1e-6);
  let seed = 12345;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  for (let i = 0; i < n; i += 1) {
    const t = i / sr;
    const env = Math.min(1, t / 0.03) * Math.min(1, (durSec - t) / 0.12);
    let s = 0;
    for (let h = 1; h <= H; h += 1) s += (amps[h - 1] / norm) * Math.sin(2 * Math.PI * h * f0 * t);
    out[i] = (s / 3 + noise * rand()) * env;
  }
  return out;
}
