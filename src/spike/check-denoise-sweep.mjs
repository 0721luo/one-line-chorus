// 参数扫描：一次跑多组参数，打印 D1~D7 汇总，便于定位问题。
// 用法：node src/spike/check-denoise-sweep.mjs [--set '[{"estimator":"lsa"},...]'] [--file params.json] [--only white]
import fs from 'node:fs';
import { denoise } from '../core/voice/denoise.mjs';
import {
  loadClean, makeMix, siSdr, sdrScale, fluxPeakRatio, clickRatio, SR,
} from './check-denoise-harness.mjs';

const argv = process.argv.slice(2);
const setIdx = argv.indexOf('--set');
const fileIdx = argv.indexOf('--file');
const SETS = fileIdx >= 0 ? JSON.parse(fs.readFileSync(argv[fileIdx + 1], 'utf8'))
  : setIdx >= 0 ? JSON.parse(argv[setIdx + 1]) : [{}];
const ONLY = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null;

const clean = loadClean(3);
const NEED = { white: { 5: 3, 0: 2, '-5': 1 }, pink: { 5: 2, 0: 1, '-5': 0.5 } };
const SCEN = [];
for (const kind of ['white', 'pink']) {
  if (ONLY && ONLY !== kind) continue;
  for (const snr of [5, 0, -5]) SCEN.push({ kind, snr });
}

const fmt = (v, w = 6) => v.toFixed(2).padStart(w);
console.log('参数'.padEnd(46), 'D1   ', 'D2    ', 'D3    ', 'D4    ', 'D5(粉 5/0/-5)      ', 'D6max ', 'D7max ', 'D6(白5/0/-5 粉5/0/-5)      ', '结果');
for (const opts of SETS) {
  const rows = [];
  for (const { kind, snr } of SCEN) {
    const { mix, noise } = makeMix(clean, kind, snr);
    const d = denoise(mix, SR, opts);
    const before = siSdr(mix, clean), after = siSdr(d.signal, clean);
    const a = sdrScale(d.signal, clean);
    const resid = new Float32Array(clean.length);
    for (let i = 0; i < clean.length; i += 1) resid[i] = d.signal[i] - a * clean[i];
    const d6 = fluxPeakRatio(resid).ratio / fluxPeakRatio(noise).ratio;
    const ck = clickRatio(d.signal, clean);
    rows.push({ kind, snr, gain: after - before, need: NEED[kind][String(snr)], d6, ck: ck.vsRef });
  }
  const d1 = siSdr(denoise(clean, SR, opts).signal, clean);
  const g = (kind, snr) => rows.find((r) => r.kind === kind && r.snr === snr)?.gain ?? NaN;
  const d6max = Math.max(...rows.map((r) => r.d6));
  const d7max = Math.max(...rows.map((r) => r.ck));
  const pass = d1 >= 30 && rows.every((r) => r.gain >= r.need) && d6max <= 1.5 && d7max < 4;
  const label = JSON.stringify(opts).slice(0, 44).padEnd(46);
  const d6all = SCEN.map((s) => (rows.find((r) => r.kind === s.kind && r.snr === s.snr)?.d6 ?? NaN).toFixed(2)).join('/');
  console.log(label, fmt(d1, 5), fmt(g('white', 5)), fmt(g('white', 0)), fmt(g('white', -5)),
    `${fmt(g('pink', 5))}/${fmt(g('pink', 0))}/${fmt(g('pink', -5))}`.padEnd(19), fmt(d6max), fmt(d7max), d6all.padEnd(29), pass ? '✅PASS' : '❌');
}
