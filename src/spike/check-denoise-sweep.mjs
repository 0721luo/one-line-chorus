// 参数扫描（新版夹具）：每组参数在 2 参考 × N 种子 × 6 场景上取最差值。
// 用法：node src/spike/check-denoise-sweep.mjs --file params.json [--seeds 1,2]
import fs from 'node:fs';
import { denoise } from '../core/voice/denoise.mjs';
import {
  REFS, loadRef, makeMix, siSdr, sdrScale, activeMask, applyMask, levelDeviationDb, delaySamples,
  fluxPeakRatio, narrowPeakPersistence, clickRatio, localAnomaly, edgeCheck, switchAnomaly, SR,
} from './check-denoise-harness.mjs';

const argv = process.argv.slice(2);
const fileIdx = argv.indexOf('--file');
const SETS = fileIdx >= 0 ? JSON.parse(fs.readFileSync(argv[fileIdx + 1], 'utf8')) : [{}];
const seedIdx = argv.indexOf('--seeds');
const SEEDS = seedIdx >= 0 ? argv[seedIdx + 1].split(',').map(Number) : [1, 2];
const NEED = { white: { 5: 3, 0: 2, '-5': 1 }, pink: { 5: 2, 0: 1, '-5': 0.5 } };
const SCEN = [];
for (const kind of ['white', 'pink']) for (const snr of [5, 0, -5]) SCEN.push({ kind, snr });

const cache = REFS.map((ref) => {
  const clean = loadRef(ref.name);
  const { mask } = activeMask(clean);
  const quiet = new Uint8Array(clean.length);
  for (let i = 0; i < clean.length; i += 1) quiet[i] = mask[i] ? 0 : 1;
  return { name: ref.name, clean, mask, quiet, cleanAct: applyMask(clean, mask) };
});

console.log('参数'.padEnd(44), 'D1min ', 'D2min ', 'D3min ', 'D4min ', 'D5(5/0/-5)      ', 'D6max ', '持续性', 'D7max ', 'Amax ', '结果');
for (const opts of SETS) {
  const rows = [];
  let d1min = Infinity, lvlMax = 0, delayMax = 0, lenOk = true;
  for (const c of cache) {
    const y1 = denoise(c.clean, SR, opts).signal;
    d1min = Math.min(d1min, siSdr(y1, c.clean));
    lvlMax = Math.max(lvlMax, Math.abs(levelDeviationDb(y1, c.clean)));
    delayMax = Math.max(delayMax, Math.abs(delaySamples(y1, c.clean)));
    lenOk = lenOk && y1.length === c.clean.length;
    for (const seed of SEEDS) {
      for (const { kind, snr } of SCEN) {
        const { mix, noise } = makeMix(c.clean, kind, snr, seed);
        const y = denoise(mix, SR, opts).signal;
        const after = siSdr(y, c.clean), before = siSdr(mix, c.clean);
        const afterA = siSdr(applyMask(y, c.mask), c.cleanAct), beforeA = siSdr(applyMask(mix, c.mask), c.cleanAct);
        const a = sdrScale(y, c.clean);
        const resid = new Float32Array(c.clean.length);
        for (let i = 0; i < c.clean.length; i += 1) resid[i] = y[i] - a * c.clean[i];
        const flRes = fluxPeakRatio(resid).ratio, flNoise = fluxPeakRatio(noise).ratio;
        const pkRes = narrowPeakPersistence(resid, c.quiet), pkNoise = narrowPeakPersistence(noise, c.quiet);
        rows.push({
          kind, snr, gain: after - before, gainA: afterA - beforeA, need: NEED[kind][String(snr)],
          d6: flNoise > 1e-12 ? flRes / flNoise : 0,
          persist: pkNoise.meanRun > 1e-9 ? pkRes.meanRun / pkNoise.meanRun : 0,
          ck: clickRatio(y, c.clean).vsRef, anom: localAnomaly(y).max,
          edge: edgeCheck(y, mix), sw: switchAnomaly(y, mix).maxAnomalyAtSwitch,
        });
      }
    }
  }
  const g = (kind, snr) => Math.min(...rows.filter((r) => r.kind === kind && r.snr === snr).map((r) => r.gain));
  const d6max = Math.max(...rows.map((r) => r.d6));
  const persistMax = Math.max(...rows.map((r) => r.persist));
  const d7max = Math.max(...rows.map((r) => r.ck));
  const amax = Math.max(...rows.map((r) => r.anom));
  const edgeMax = Math.max(...rows.flatMap((r) => [r.edge.head, r.edge.tail]));
  const swMax = Math.max(...rows.map((r) => r.sw));
  const d1pass = d1min >= 30 && lvlMax <= 1 && delayMax === 0 && lenOk;
  const d25pass = rows.every((r) => r.gain >= r.need);
  const d7pass = d7max < 4 && edgeMax < 2 && swMax < 8 && amax < 12;
  const f = (v, w = 6) => v.toFixed(2).padStart(w);
  console.log(JSON.stringify(opts).slice(0, 42).padEnd(44), f(d1min, 5), f(g('white', 5)), f(g('white', 0)), f(g('white', -5)),
    `${f(g('pink', 5))}/${f(g('pink', 0))}/${f(g('pink', -5))}`.padEnd(17), f(d6max), f(persistMax), f(d7max), f(amax, 5),
    `${d1pass && d25pass && d7pass ? '✅' : '❌'} D1=${d1pass ? 'P' : 'F'} D25=${d25pass ? 'P' : 'F'} D7=${d7pass ? 'P' : 'F'}`);
}
