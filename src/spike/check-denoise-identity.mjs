// 正确性自检（identity / 放大 bug 回归 / 契约）：
//   I1  STFT→ISTFT 往返（增益全 1）必须 ≈ 原信号（SI-SDR ≥ 40dB）
//   I2  denoise(unityGain) 走完整管线仍 ≈ 原信号
//   I3  纯噪声输入：输出 RMS 不得大于输入（历史 bug 是被放大）
//   I4  噪声估计精度：估计的噪声功率谱 vs 真实噪声功率谱（应在 ±3dB 内）
//   I5  增益恒在 [floor, 1] 内
//   I6  主管线契约（ok / 等长 / 无 NaN / presence）+ 耗时
//   I7  边界输入：极短、全零、别的采样率、空输入、采样率过低
//   I8  直通判定：干净输入 β<1，噪声输入 β=1
//   I9  presence 输出：范围 [0,1]、长度=帧数、与活动语音掩码正相关
import { stft } from '../core/voice/dsp.js';
import {
  denoise, stftRoundTrip, estimateNoise, powerSpectrum, computeGains, DENOISE_DEFAULTS,
} from '../core/voice/denoise.mjs';
import {
  loadRef, makeMix, whiteNoise, pinkNoise, rmsOf, siSdr, activeMask, SR,
} from './check-denoise-harness.mjs';

const clean = loadRef('clean-interview');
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
  const n = gen(clean.length, 1);
  for (let i = 0; i < n.length; i += 1) n[i] *= 0.1;
  const d = denoise(n, SR);
  const rin = rmsOf(n), rout = rmsOf(d.signal);
  check(`I3 纯${kind}噪声不放大`, rout <= rin, `RMS ${db(rin).toFixed(2)} → ${db(rout).toFixed(2)} dBFS（衰减 ${(db(rin) - db(rout)).toFixed(1)}dB）`);
}
// I4 噪声估计精度
for (const [kind, gen] of [['white', whiteNoise], ['pink', pinkNoise]]) {
  const n = gen(clean.length, 1);
  for (let i = 0; i < n.length; i += 1) n[i] *= 0.1;
  const o = { ...DENOISE_DEFAULTS };
  const pad = o.frame;
  const xp = new Float32Array(n.length + 2 * pad);
  xp.set(n, pad);
  const st = stft(xp, { frame: o.frame, hop: o.hop });
  const T = st.frames.length, K = o.frame / 2 + 1;
  const P = powerSpectrum(st, K);
  const { lam } = estimateNoise(P, T, K, SR, o.hop, o);
  let pTrue = 0, pEst = 0;
  for (let i = 0; i < P.length; i += 1) { pTrue += P[i]; pEst += lam[i]; }
  pTrue /= P.length; pEst /= lam.length;
  const err = 10 * Math.log10(pEst / pTrue);
  check(`I4 ${kind}噪声估计精度`, Math.abs(err) <= 3, `估计/真实 = ${err.toFixed(2)} dB（要求 |err| ≤ 3）`);
}
// I5 增益范围
{
  const { mix } = makeMix(clean, 'white', 0, 1);
  const o = { ...DENOISE_DEFAULTS };
  const pad = o.frame;
  const xp = new Float32Array(mix.length + 2 * pad);
  xp.set(mix, pad);
  const st = stft(xp, { frame: o.frame, hop: o.hop });
  const T = st.frames.length, K = o.frame / 2 + 1;
  const P = powerSpectrum(st, K);
  const { lam } = estimateNoise(P, T, K, SR, o.hop, o);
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
// I6 契约 + 耗时
{
  const t0 = performance.now();
  const d = denoise(clean, SR);
  const ms = performance.now() - t0;
  let nan = 0;
  for (let i = 0; i < d.signal.length; i += 1) if (!Number.isFinite(d.signal[i])) nan += 1;
  const ok = d.ok === true && d.signal instanceof Float32Array && d.signal.length === clean.length && nan === 0
    && d.presence instanceof Float32Array;
  check('I6 契约与耗时', ok, `ok=${d.ok} 长度 ${d.signal.length}/${clean.length} presence=${d.presence?.length}帧 NaN=${nan}，12 秒耗时 ${ms.toFixed(0)}ms`);
  console.log('  stats =', JSON.stringify(d.stats));
}
// I7 边界输入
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
  check('I7 边界输入', ok, `极短(${d1.signal.length}) 全零(${d2.ok}) 44.1k(${d3.ok}, frame=${d3.stats?.frame}) 空输入(${d4.ok === false}) 采样率过低(${d5.ok === false}) NaN=${nan}`);
}
// I8 直通判定
{
  const c = denoise(clean, SR).stats;
  const { mix } = makeMix(clean, 'white', 5, 1);
  const n = denoise(mix, SR).stats;
  check('I8 直通判定', c.bypass < 1 && n.bypass === 1,
    `干净输入 β=${c.bypass.toFixed(2)}（NSR ${c.globalNsrDb.toFixed(1)}dB）；5dB 白噪 β=${n.bypass.toFixed(2)}（NSR ${n.globalNsrDb.toFixed(1)}dB）`);
}
// I9 presence 输出
{
  const d = denoise(clean, SR);
  const { mask } = activeMask(clean);
  const hop = d.stats.hop;
  let mn = Infinity, mx = -Infinity, nAct = 0, nQuiet = 0, sAct = 0, sQuiet = 0;
  for (let t = 0; t < d.presence.length; t += 1) {
    const v = d.presence[t];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
    const c = Math.min(mask.length - 1, t * hop + (hop >> 1));
    if (mask[c]) { nAct += 1; sAct += v; } else { nQuiet += 1; sQuiet += v; }
  }
  const ok = mn >= 0 && mx <= 1 && d.presence.length === d.stats.frames && sAct / Math.max(1, nAct) > sQuiet / Math.max(1, nQuiet);
  check('I9 presence 输出', ok,
    `长度 ${d.presence.length}=帧数 ${d.stats.frames}，范围 [${mn.toFixed(2)}, ${mx.toFixed(2)}]，活动帧均值 ${(sAct / Math.max(1, nAct)).toFixed(2)} > 静音帧均值 ${(sQuiet / Math.max(1, nQuiet)).toFixed(2)}`);
}

// I10 analysis 模式冒烟：保守副本应当"更少处理"（平均增益更高），且契约一致
{
  const { mix } = makeMix(clean, 'white', 0, 1);
  const full = denoise(mix, SR, { mode: 'full' });
  const ana = denoise(mix, SR, { mode: 'analysis' });
  const ok = ana.ok && ana.signal.length === mix.length && ana.stats.mode === 'analysis'
    && ana.stats.meanGain >= full.stats.meanGain && ana.presence instanceof Float32Array;
  check('I10 analysis 模式', ok,
    `full 平均增益 ${full.stats.meanGain.toFixed(3)}，analysis 平均增益 ${ana.stats.meanGain.toFixed(3)}（应更高=更少处理），下限 ${ana.stats.gainFloorDb}dB`);
}

console.log(fail === 0 ? '\n全部自检通过' : `\n有 ${fail} 项自检未通过`);
process.exit(fail === 0 ? 0 : 1);
