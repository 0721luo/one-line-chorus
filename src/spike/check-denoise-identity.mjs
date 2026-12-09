// 正确性自检（identity / 放大 bug 回归）：
//   I1  STFT→ISTFT 往返（增益全 1）必须 ≈ 原信号（SI-SDR ≥ 40dB）
//   I2  denoise(unityGain) 走完整管线仍 ≈ 原信号
//   I3  纯噪声输入：输出 RMS 不得大于输入（历史 bug 是被放大）
//   I4  噪声估计精度：估计的噪声功率谱 vs 真实噪声功率谱（应在 ±3dB 内）
//   I5  增益恒在 [floor, 1] 内
import { stft } from '../core/voice/dsp.js';
import { denoise, stftRoundTrip, estimateNoise, powerSpectrum, DENOISE_DEFAULTS } from '../core/voice/denoise.mjs';
import { loadClean, whiteNoise, pinkNoise, rmsOf, siSdr, SR } from './check-denoise-harness.mjs';

const clean = loadClean(3);
const db = (v) => 20 * Math.log10(Math.max(1e-12, v));
let fail = 0;
const check = (name, ok, detail) => {
  if (!ok) fail += 1;
  console.log(`  ${ok ? '✅' : '❌'} ${name}：${detail}`);
};

console.log('=== identity / 正确性自检 ===');

// I1 往返
{
  const { out } = stftRoundTrip(clean, { frame: 512, hop: 128 });
  const s = siSdr(out, clean);
  check('I1 STFT→ISTFT 往返（增益=1）', s >= 40, `SI-SDR = ${s.toFixed(1)} dB（要求 ≥40）`);
}
// I2 完整管线 unityGain
{
  const d = denoise(clean, SR, { unityGain: true });
  const s = siSdr(d.signal, clean);
  check('I2 denoise(unityGain) 全管线', s >= 40, `SI-SDR = ${s.toFixed(1)} dB（要求 ≥40）`);
}
// I3 纯噪声不得放大
for (const [kind, gen] of [['white', whiteNoise], ['pink', pinkNoise]]) {
  const n = gen(clean.length);
  for (let i = 0; i < n.length; i += 1) n[i] *= 0.1;
  const d = denoise(n, SR);
  const rin = rmsOf(n), rout = rmsOf(d.signal);
  check(`I3 纯${kind}噪声不放大`, rout <= rin, `RMS ${db(rin).toFixed(2)} → ${db(rout).toFixed(2)} dBFS（衰减 ${(db(rin) - db(rout)).toFixed(1)}dB）`);
}
// I4 噪声估计精度
for (const [kind, gen] of [['white', whiteNoise], ['pink', pinkNoise]]) {
  const n = gen(clean.length);
  for (let i = 0; i < n.length; i += 1) n[i] *= 0.1;
  const o = { ...DENOISE_DEFAULTS };
  const pad = o.frame;
  const xp = new Float32Array(n.length + 2 * pad);
  xp.set(n, pad);
  const st = stft(xp, { frame: o.frame, hop: o.hop });
  const T = st.frames.length, K = o.frame / 2 + 1;
  const P = powerSpectrum(st, K);
  const { lam } = estimateNoise(P, T, K, SR, o.hop, o);
  // 真实噪声功率谱（同一 STFT 下的时间平均）
  let pTrue = 0, pEst = 0;
  for (let i = 0; i < P.length; i += 1) { pTrue += P[i]; pEst += lam[i]; }
  pTrue /= P.length; pEst /= lam.length;
  const err = 10 * Math.log10(pEst / pTrue);
  check(`I4 ${kind}噪声估计精度`, Math.abs(err) <= 3, `估计/真实 = ${err.toFixed(2)} dB（要求 |err| ≤ 3）`);
}
// I5 增益范围
{
  const n = whiteNoise(clean.length);
  for (let i = 0; i < n.length; i += 1) n[i] *= 0.1;
  for (let i = 0; i < clean.length; i += 1) n[i] += clean[i];
  const o = { ...DENOISE_DEFAULTS };
  const pad = o.frame;
  const xp = new Float32Array(n.length + 2 * pad);
  xp.set(n, pad);
  const st = stft(xp, { frame: o.frame, hop: o.hop });
  const T = st.frames.length, K = o.frame / 2 + 1;
  const P = powerSpectrum(st, K);
  const { lam } = estimateNoise(P, T, K, SR, o.hop, o);
  const { computeGains } = await import('../core/voice/denoise.mjs');
  const G = computeGains(P, lam, T, K, SR, o.hop, o);
  let mn = Infinity, mx = -Infinity, nan = 0;
  for (let i = 0; i < G.length; i += 1) {
    if (!Number.isFinite(G[i])) { nan += 1; continue; }
    if (G[i] < mn) mn = G[i];
    if (G[i] > mx) mx = G[i];
  }
  const floor = 10 ** (o.gainFloorDb / 20);
  check('I5 增益范围', nan === 0 && mn >= floor - 1e-9 && mx <= 1 + 1e-9,
    `min=${db(mn).toFixed(1)}dB max=${db(mx).toFixed(2)}dB NaN=${nan}（要求 [${o.gainFloorDb}dB, 0dB]）`);
}

console.log(fail === 0 ? '\n全部自检通过' : `\n有 ${fail} 项自检未通过`);

// I6 主管线契约 + 耗时（6 秒整段）
{
  const full = loadClean(6);
  const t0 = performance.now();
  const d = denoise(full, SR);
  const ms = performance.now() - t0;
  let nan = 0;
  for (let i = 0; i < d.signal.length; i += 1) if (!Number.isFinite(d.signal[i])) nan += 1;
  const ok = d.ok === true && d.signal instanceof Float32Array && d.signal.length === full.length && nan === 0;
  console.log(`  ${ok ? '✅' : '❌'} I6 契约与耗时：ok=${d.ok} 长度 ${d.signal.length}/${full.length} NaN=${nan}，6 秒耗时 ${ms.toFixed(0)}ms`);
  if (!ok) fail += 1;
  console.log('  stats =', JSON.stringify(d.stats));
}

// I7 边界输入：极短、全零、别的采样率
{
  const short = clean.subarray(0, 100);
  const d1 = denoise(short, SR);
  const zeros = new Float32Array(2000);
  const d2 = denoise(zeros, SR);
  const d3 = denoise(clean, 44100);
  const d4 = denoise(new Float32Array(0), SR);
  const d5 = denoise(clean, 1000);
  let nan = 0;
  for (const v of [...d1.signal, ...d2.signal, ...d3.signal]) if (!Number.isFinite(v)) nan += 1;
  const ok = d1.ok && d1.signal.length === 100 && d2.ok && d3.ok && d3.signal.length === clean.length
    && nan === 0 && d4.ok === false && d5.ok === false;
  console.log(`  ${ok ? '✅' : '❌'} I7 边界输入：极短(${d1.signal.length}) 全零(${d2.ok}) 44.1k(${d3.ok}, frame=${d3.stats?.frame}) 空输入(${d4.ok === false}) 采样率过低(${d5.ok === false}) NaN=${nan}`);
  if (!ok) fail += 1;
}

console.log(fail === 0 ? '\n全部自检通过（含契约）' : `\n有 ${fail} 项自检未通过`);
process.exit(fail === 0 ? 0 : 1);
