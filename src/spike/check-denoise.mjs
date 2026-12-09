// 职责：降噪验收测试——干净人声 + 可控噪声（白噪/粉噪）→ 降噪 → 与干净参考比 SI-SDR，
//       并检查音乐噪声（D6）与咔哒（D7）。
// 用法：node src/spike/check-denoise.mjs [--opts '{"estimator":"lsa"}'] [--quiet]
import { denoise } from '../core/voice/denoise.mjs';
import {
  loadClean, makeMix, rmsOf, siSdr, sdrScale, fluxPeakRatio, kurtosisRatio, clickRatio,
  noiseGate, SR,
} from './check-denoise-harness.mjs';

const argv = process.argv.slice(2);
const optIdx = argv.indexOf('--opts');
const OPTS = optIdx >= 0 ? JSON.parse(argv[optIdx + 1]) : {};
const QUIET = argv.includes('--quiet');

const clean = loadClean(3);
const refRms = rmsOf(clean);

// 判据
const NEED = { white: { 5: 3, 0: 2, '-5': 1 }, pink: { 5: 2, 0: 1, '-5': 0.5 } };
const SCEN = [];
for (const kind of ['white', 'pink']) for (const snr of [5, 0, -5]) SCEN.push({ kind, snr });

const rows = [];
for (const { kind, snr } of SCEN) {
  const { mix, noise } = makeMix(clean, kind, snr);
  const d = denoise(mix, SR, OPTS);
  if (d.ok === false) { console.log('降噪失败', d.message); process.exit(1); }
  const g = noiseGate(mix, SR);
  const before = siSdr(mix, clean);
  const after = siSdr(d.signal, clean);
  const gate = siSdr(g.signal, clean);
  // 残余（按 SI-SDR 的最优缩放对齐）
  const a = sdrScale(d.signal, clean);
  const resid = new Float32Array(clean.length);
  for (let i = 0; i < clean.length; i += 1) resid[i] = d.signal[i] - a * clean[i];
  const flRes = fluxPeakRatio(resid), flNoise = fluxPeakRatio(noise);
  const d6 = flNoise.ratio > 1e-12 ? flRes.ratio / flNoise.ratio : 0;
  const kr = kurtosisRatio(resid, noise);
  const ck = clickRatio(d.signal, clean);
  const need = NEED[kind][String(snr)];
  rows.push({
    kind, snr, before, gate, after, gain: after - before, need,
    pass: after - before >= need,
    d6, kr, ckVsRef: ck.vsRef, ckOutlier: ck.outlier,
    d6pass: d6 <= 1.5, d7pass: ck.vsRef < 4,
  });
}

// D1 干净直通
const dClean = denoise(clean, SR, OPTS);
const d1 = siSdr(dClean.signal, clean);
const ckClean = clickRatio(dClean.signal, clean);

if (!QUIET) {
  console.log('=== 降噪验收（D1~D7） ===');
  console.log(`参数：${JSON.stringify(OPTS)}`);
  console.log(`参考：seg-48-54.wav 前 3s，RMS ${(20 * Math.log10(refRms)).toFixed(1)} dBFS\n`);
  console.log('| 场景 | 混合 SI-SDR | 噪声门(基线) | 新算法 | 提升 | 要求 | 达标 |');
  console.log('|---|---|---|---|---|---|---|');
  for (const r of rows) {
    console.log(`| ${r.kind} ${r.snr}dB | ${r.before.toFixed(2)} | ${r.gate.toFixed(2)} | ${r.after.toFixed(2)} | ${r.gain >= 0 ? '+' : ''}${r.gain.toFixed(2)} | ≥+${r.need} | ${r.pass ? '✅' : '❌'} |`);
  }
  console.log('\n| 音乐噪声 D6 / 咔哒 D7 | 残余通量峰比 | 噪声基线 | 比值(≤1.5) | 峭度比 | 最大Δ/干净最大Δ (<4) | 最大Δ/P99.9Δ |');
  console.log('|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const fl = fluxPeakRatio(makeMix(clean, r.kind, r.snr).noise);
    console.log(`| ${r.kind} ${r.snr}dB | ${(r.d6 * fl.ratio).toFixed(2)} | ${fl.ratio.toFixed(2)} | ${r.d6.toFixed(2)} ${r.d6pass ? '✅' : '❌'} | ${r.kr.toFixed(2)} | ${r.ckVsRef.toFixed(2)} ${r.d7pass ? '✅' : '❌'} | ${r.ckOutlier.toFixed(2)} |`);
  }
  console.log(`\nD1 干净直通：SI-SDR = ${d1.toFixed(1)} dB（要求 ≥30） ${d1 >= 30 ? '✅' : '❌'}；最大Δ/干净最大Δ = ${ckClean.vsRef.toFixed(2)}`);
}

const d2 = rows.find((r) => r.kind === 'white' && r.snr === 5);
const d3 = rows.find((r) => r.kind === 'white' && r.snr === 0);
const d4 = rows.find((r) => r.kind === 'white' && r.snr === -5);
const pink = rows.filter((r) => r.kind === 'pink');
const allPass = d1 >= 30 && rows.every((r) => r.pass) && rows.every((r) => r.d6pass) && rows.every((r) => r.d7pass);
console.log(`SUMMARY D1=${d1.toFixed(1)} D2=${d2.gain.toFixed(2)} D3=${d3.gain.toFixed(2)} D4=${d4.gain.toFixed(2)} D5=${pink.map((p) => p.gain.toFixed(2)).join('/')} D6max=${Math.max(...rows.map((r) => r.d6)).toFixed(2)} D7max=${Math.max(...rows.map((r) => r.ckVsRef)).toFixed(2)} ALL=${allPass ? 'PASS' : 'FAIL'}`);
process.exit(allPass ? 0 : 1);
