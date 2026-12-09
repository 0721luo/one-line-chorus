// 稳健性验证：换时间窗（含"整段几乎没有停顿"的窗）、换噪声种子，确认验收不是只对某一段成立。
// 用法：node src/spike/check-denoise-robust.mjs [--file params.json]
import fs from 'node:fs';
import { denoise } from '../core/voice/denoise.mjs';
import {
  REFS, loadRef, makeMix, siSdr, sdrScale, activeMask, applyMask, levelDeviationDb, delaySamples,
  fluxPeakRatio, narrowPeakPersistence, clickRatio, localAnomaly, edgeCheck, switchAnomaly, SR,
} from './check-denoise-harness.mjs';

const argv = process.argv.slice(2);
const fileIdx = argv.indexOf('--file');
const SETS = fileIdx >= 0 ? JSON.parse(fs.readFileSync(argv[fileIdx + 1], 'utf8')) : [null];
const WINDOWS = [
  { name: '0-6s', start: 0, dur: 6 },
  { name: '3-9s', start: 3, dur: 6 },
  { name: '6-12s', start: 6, dur: 6 },
  { name: '0-12s', start: 0, dur: null },
];
const SEEDS = [1, 2];
const NEED = { white: { 5: 3, 0: 2, '-5': 1 }, pink: { 5: 2, 0: 1, '-5': 0.5 } };
const SCEN = [];
for (const kind of ['white', 'pink']) for (const snr of [5, 0, -5]) SCEN.push({ kind, snr });

function runMatrix(opts, verbose) {
  const rows = [];
  const d1rows = [];
  for (const ref of REFS) {
    for (const win of WINDOWS) {
      const clean = loadRef(ref.name, { startSec: win.start, durSec: win.dur });
      const { mask, activeRatio } = activeMask(clean);
      const quiet = new Uint8Array(clean.length);
      for (let i = 0; i < clean.length; i += 1) quiet[i] = mask[i] ? 0 : 1;
      const d = denoise(clean, SR, opts ?? {});
      const y1 = d.signal;
      d1rows.push({
        ref: ref.name, win: win.name, sdr: siSdr(y1, clean), level: levelDeviationDb(y1, clean),
        delay: delaySamples(y1, clean), len: y1.length === clean.length, beta: d.stats.bypass,
        nsr: d.stats.globalNsrDb, activeRatio,
      });
      for (const seed of SEEDS) {
        for (const { kind, snr } of SCEN) {
          const { mix, noise } = makeMix(clean, kind, snr, seed);
          const y = denoise(mix, SR, opts ?? {}).signal;
          const before = siSdr(mix, clean), after = siSdr(y, clean);
          const a = sdrScale(y, clean);
          const resid = new Float32Array(clean.length);
          for (let i = 0; i < clean.length; i += 1) resid[i] = y[i] - a * clean[i];
          const flRes = fluxPeakRatio(resid).ratio, flNoise = fluxPeakRatio(noise).ratio;
          const pkRes = narrowPeakPersistence(resid, quiet), pkNoise = narrowPeakPersistence(noise, quiet);
          const e = edgeCheck(y, mix);
          rows.push({
            ref: ref.name, win: win.name, seed, kind, snr, gain: after - before, need: NEED[kind][String(snr)],
            margin: after - before - NEED[kind][String(snr)],
            d6: flNoise > 1e-12 ? flRes / flNoise : 0,
            persist: pkNoise.meanRun > 1e-9 ? pkRes.meanRun / pkNoise.meanRun : 0,
            ck: clickRatio(y, clean).vsRef, anom: localAnomaly(y).max,
            edgeMax: Math.max(e.head, e.tail), sw: switchAnomaly(y, mix).maxAnomalyAtSwitch,
          });
        }
      }
    }
  }
  const d1min = Math.min(...d1rows.map((r) => r.sdr));
  const lvlMax = Math.max(...d1rows.map((r) => Math.abs(r.level)));
  const delayMax = Math.max(...d1rows.map((r) => Math.abs(r.delay)));
  const lenOk = d1rows.every((r) => r.len);
  const minMargin = Math.min(...rows.map((r) => r.margin));
  const d6max = Math.max(...rows.map((r) => r.d6));
  const persistMax = Math.max(...rows.map((r) => r.persist));
  const d7max = Math.max(...rows.map((r) => r.ck));
  const amax = Math.max(...rows.map((r) => r.anom));
  const edgeMax = Math.max(...rows.map((r) => r.edgeMax));
  const swMax = Math.max(...rows.map((r) => r.sw));
  const d1pass = d1min >= 30 && lvlMax <= 1 && delayMax === 0 && lenOk;
  const d25pass = minMargin >= 0;
  const d7pass = d7max < 4 && edgeMax < 2 && swMax < 8 && amax < 12;
  if (verbose) {
    console.log('### D1 干净直通（各时间窗）');
    console.log('| 参考 | 窗 | SI-SDR | 电平偏差 | 延迟 | 等长 | β | 全局NSR | 活动占比 |');
    console.log('|---|---|---|---|---|---|---|---|---|');
    for (const r of d1rows) {
      console.log(`| ${r.ref} | ${r.win} | ${r.sdr.toFixed(2)} ${r.sdr >= 30 ? '✅' : '❌'} | ${r.level.toFixed(2)}dB | ${r.delay} | ${r.len ? '✅' : '❌'} | ${r.beta.toFixed(2)} | ${r.nsr.toFixed(1)} | ${(r.activeRatio * 100).toFixed(0)}% |`);
    }
    console.log('\n### D2~D5 最差提升（按窗）');
    console.log('| 参考 | 窗 | 白5 | 白0 | 白-5 | 粉5 | 粉0 | 粉-5 |');
    console.log('|---|---|---|---|---|---|---|---|');
    for (const ref of REFS) {
      for (const win of WINDOWS) {
        const g = (kind, snr) => Math.min(...rows.filter((r) => r.ref === ref.name && r.win === win.name && r.kind === kind && r.snr === snr).map((r) => r.gain));
        console.log(`| ${ref.name} | ${win.name} | ${g('white', 5).toFixed(2)} | ${g('white', 0).toFixed(2)} | ${g('white', -5).toFixed(2)} | ${g('pink', 5).toFixed(2)} | ${g('pink', 0).toFixed(2)} | ${g('pink', -5).toFixed(2)} |`);
      }
    }
  }
  return { d1min, lvlMax, delayMax, lenOk, minMargin, d6max, persistMax, d7max, amax, edgeMax, swMax, d1pass, d25pass, d7pass };
}

if (fileIdx >= 0) {
  console.log('=== 参数 × 稳健性矩阵（2 参考 × 4 窗 × 2 种子 × 6 场景 = 96 组）最差值 ===');
  console.log('参数'.padEnd(44), 'D1min ', 'D2-D5最小余量', 'D6max ', '持续性', 'D7max ', 'Amax ', '结果');
  for (const opts of SETS) {
    const r = runMatrix(opts, false);
    console.log(JSON.stringify(opts).slice(0, 42).padEnd(44), r.d1min.toFixed(2).padStart(6), r.minMargin.toFixed(2).padStart(12), r.d6max.toFixed(2).padStart(8), r.persistMax.toFixed(2).padStart(7), r.d7max.toFixed(2).padStart(7), r.amax.toFixed(1).padStart(6),
      `${r.d1pass && r.d25pass && r.d7pass ? '✅' : '❌'} D1=${r.d1pass ? 'P' : 'F'} D25=${r.d25pass ? 'P' : 'F'} D7=${r.d7pass ? 'P' : 'F'}`);
  }
  process.exit(0);
}

console.log('=== 稳健性验证（2 参考 × 4 时间窗 × 2 种子 × 6 场景，默认参数） ===');
const r = runMatrix(null, true);
console.log(`\n最差值：D1min=${r.d1min.toFixed(2)} 电平偏差max=${r.lvlMax.toFixed(2)}dB 延迟max=${r.delayMax} 等长=${r.lenOk} | D2-D5最小余量=${r.minMargin.toFixed(2)} | D6max=${r.d6max.toFixed(2)} 持续性max=${r.persistMax.toFixed(2)} | D7max=${r.d7max.toFixed(2)} Amax=${r.amax.toFixed(1)} 首尾max=${r.edgeMax.toFixed(2)} 切换点Amax=${r.swMax.toFixed(1)}`);
console.log(r.d1pass && r.d25pass && r.d7pass ? '全部组合通过' : '有组合未通过');
process.exit(r.d1pass && r.d25pass && r.d7pass ? 0 : 1);
