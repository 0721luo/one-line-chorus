// 稳健性验证：换干净源片段、换噪声种子，确认验收不是只对"前 3 秒 + 固定种子"成立。
// 用法：
//   node src/spike/check-denoise-robust.mjs                    # 默认参数，3 片段 × 2 种子 × 6 场景明细
//   node src/spike/check-denoise-robust.mjs --file params.json # 每组参数在全部组合上的最差值
import fs from 'node:fs';
import { denoise } from '../core/voice/denoise.mjs';
import {
  load, CLEAN_PATH, makeMix, siSdr, sdrScale, fluxPeakRatio, clickRatio, SR,
} from './check-denoise-harness.mjs';

const argv = process.argv.slice(2);
const fileIdx = argv.indexOf('--file');
const SETS = fileIdx >= 0 ? JSON.parse(fs.readFileSync(argv[fileIdx + 1], 'utf8')) : [null];

const full = load(CLEAN_PATH);
const SEGS = [
  { name: '0-3s', off: 0 },
  { name: '1.5-4.5s', off: Math.round(1.5 * SR) },
  { name: '3-6s', off: Math.round(3 * SR) },
];
const SEEDS = [7, 2024];
const NEED = { white: { 5: 3, 0: 2, '-5': 1 }, pink: { 5: 2, 0: 1, '-5': 0.5 } };
const SCEN = [];
for (const kind of ['white', 'pink']) for (const snr of [5, 0, -5]) SCEN.push({ kind, snr });

function runMatrix(opts) {
  const rows = [];
  let d1min = Infinity;
  for (const seg of SEGS) {
    const clean = full.subarray(seg.off, seg.off + Math.round(3 * SR));
    const d1 = siSdr(denoise(clean, SR, opts ?? {}).signal, clean);
    if (d1 < d1min) d1min = d1;
    for (const seed of SEEDS) {
      for (const { kind, snr } of SCEN) {
        const { mix, noise } = makeMix(clean, kind, snr, seed);
        const d = denoise(mix, SR, opts ?? {});
        const before = siSdr(mix, clean), after = siSdr(d.signal, clean);
        const a = sdrScale(d.signal, clean);
        const resid = new Float32Array(clean.length);
        for (let i = 0; i < clean.length; i += 1) resid[i] = d.signal[i] - a * clean[i];
        const d6 = fluxPeakRatio(resid).ratio / fluxPeakRatio(noise).ratio;
        rows.push({
          seg: seg.name, seed, kind, snr, gain: after - before, need: NEED[kind][String(snr)],
          margin: after - before - NEED[kind][String(snr)], d6, ck: clickRatio(d.signal, clean).vsRef,
        });
      }
    }
  }
  const minMargin = Math.min(...rows.map((r) => r.margin));
  const d6max = Math.max(...rows.map((r) => r.d6));
  const d7max = Math.max(...rows.map((r) => r.ck));
  const pass = d1min >= 30 && minMargin >= 0 && d6max <= 1.5 && d7max < 4;
  return { rows, d1min, minMargin, d6max, d7max, pass };
}

if (fileIdx >= 0) {
  console.log('=== 参数 × 稳健性矩阵（3 片段 × 2 种子 × 6 场景 = 36 组）最差值 ===');
  console.log('参数'.padEnd(46), 'D1min ', '最小余量(D2~D5)', 'D6max ', 'D7max ', '结果');
  for (const opts of SETS) {
    const r = runMatrix(opts);
    console.log(JSON.stringify(opts).slice(0, 44).padEnd(46), r.d1min.toFixed(2).padStart(6), r.minMargin.toFixed(2).padStart(10), r.d6max.toFixed(2).padStart(8), r.d7max.toFixed(2).padStart(7), r.pass ? '✅PASS' : '❌');
  }
  process.exit(0);
}

console.log('=== 稳健性验证（3 片段 × 2 种子 × 6 场景，默认参数） ===');
console.log('片段      种子 | D1    | 白5    白0    白-5  | 粉5    粉0    粉-5  | D6max | D7max | 结果');
const r = runMatrix(null);
for (const seg of SEGS) {
  for (const seed of SEEDS) {
    const pick = (kind, snr) => r.rows.find((x) => x.seg === seg.name && x.seed === seed && x.kind === kind && x.snr === snr);
    const d1 = siSdr(denoise(full.subarray(seg.off, seg.off + Math.round(3 * SR)), SR).signal, full.subarray(seg.off, seg.off + Math.round(3 * SR)));
    const g = (kind, snr) => pick(kind, snr).gain;
    const d6 = Math.max(...SCEN.map((s) => pick(s.kind, s.snr).d6));
    const d7 = Math.max(...SCEN.map((s) => pick(s.kind, s.snr).ck));
    const pass = d1 >= 30 && SCEN.every((s) => pick(s.kind, s.snr).margin >= 0) && d6 <= 1.5 && d7 < 4;
    console.log(`${seg.name.padEnd(9)} ${String(seed).padEnd(4)} | ${d1.toFixed(2)} | ${g('white', 5).toFixed(2)}  ${g('white', 0).toFixed(2)}  ${g('white', -5).toFixed(2)} | ${g('pink', 5).toFixed(2)}  ${g('pink', 0).toFixed(2)}  ${g('pink', -5).toFixed(2)} | ${d6.toFixed(2)}  | ${d7.toFixed(2)}  | ${pass ? '✅' : '❌'}`);
  }
}
console.log(r.pass ? '\n全部组合通过' : '\n有组合未通过');
process.exit(r.pass ? 0 : 1);
