// 职责：降噪验收测试——干净人声（web2 访谈参考）+ 可控噪声（白噪/粉噪）→ 降噪 → 与干净参考比 SI-SDR，
//       并检查音乐噪声（D6）与咔哒（D7）。
// 用法：node src/spike/check-denoise.mjs [--opts '{"gainFloorDb":-12}'] [--seeds 1,2,3] [--quiet]
//
// 报告口径（2026-12-09 修订）：
//   · 干净参考 = samples/web2/clean-interview*.wav（确认无伴奏）
//   · 噪声 = mulberry32 白噪/粉噪，多个固定种子
//   · SI-SDR 分"整段"与"活动语音区"两份
//   · D1 另查 电平偏差 / 等长 / 零延迟
//   · D6 = 残余谱通量孤立峰比 ÷ 同一条注入噪声的同口径基线（1.5 倍暂作诊断线），另报"非语音区窄带峰持续性"
//   · D7 = 全局最大差分比 + 局部差分异常（首尾、处理切换点）
import { denoise } from '../core/voice/denoise.mjs';
import {
  REFS, loadRef, makeMix, siSdr, sdrScale, activeMask, applyMask, levelDeviationDb, delaySamples,
  fluxPeakRatio, narrowPeakPersistence, kurtosisRatio, clickRatio, localAnomaly, edgeCheck, switchAnomaly,
  noiseGate, SR,
} from './check-denoise-harness.mjs';

const argv = process.argv.slice(2);
const optIdx = argv.indexOf('--opts');
const OPTS = optIdx >= 0 ? JSON.parse(argv[optIdx + 1]) : {};
const seedIdx = argv.indexOf('--seeds');
const SEEDS = seedIdx >= 0 ? argv[seedIdx + 1].split(',').map(Number) : [1, 2, 3];
const QUIET = argv.includes('--quiet');

const NEED = { white: { 5: 3, 0: 2, '-5': 1 }, pink: { 5: 2, 0: 1, '-5': 0.5 } };
const SCEN = [];
for (const kind of ['white', 'pink']) for (const snr of [5, 0, -5]) SCEN.push({ kind, snr });

const all = { d1: [], rows: [] };
for (const ref of REFS) {
  const clean = loadRef(ref.name);
  const { mask, activeRatio } = activeMask(clean);
  const quiet = new Uint8Array(clean.length);
  for (let i = 0; i < clean.length; i += 1) quiet[i] = mask[i] ? 0 : 1;
  const cleanAct = applyMask(clean, mask);

  // ---------------- D1 干净直通
  const dClean = denoise(clean, SR, OPTS);
  const y1 = dClean.signal;
  const d1 = {
    ref: ref.name,
    sdr: siSdr(y1, clean),
    sdrActive: siSdr(applyMask(y1, mask), cleanAct),
    level: levelDeviationDb(y1, clean),
    delay: delaySamples(y1, clean),
    sameLen: y1.length === clean.length,
    ck: clickRatio(y1, clean).vsRef,
    edge: edgeCheck(y1, clean),
    anom: localAnomaly(y1),
    sw: switchAnomaly(y1, clean),
    stats: dClean.stats,
  };
  all.d1.push(d1);

  // ---------------- D2~D5 噪声场景
  for (const seed of SEEDS) {
    for (const { kind, snr } of SCEN) {
      const { mix, noise } = makeMix(clean, kind, snr, seed);
      const d = denoise(mix, SR, OPTS);
      if (d.ok === false) { console.log('降噪失败', d.message); process.exit(1); }
      const y = d.signal;
      const before = siSdr(mix, clean), after = siSdr(y, clean);
      const beforeA = siSdr(applyMask(mix, mask), cleanAct), afterA = siSdr(applyMask(y, mask), cleanAct);
      const gate = siSdr(noiseGate(mix, SR).signal, clean);
      const a = sdrScale(y, clean);
      const resid = new Float32Array(clean.length);
      for (let i = 0; i < clean.length; i += 1) resid[i] = y[i] - a * clean[i];
      // D6：分母 = 同一条注入噪声（同一实现、同一长度）
      const flRes = fluxPeakRatio(resid).ratio, flNoise = fluxPeakRatio(noise).ratio;
      const pkRes = narrowPeakPersistence(resid, quiet), pkNoise = narrowPeakPersistence(noise, quiet);
      const ck = clickRatio(y, clean);
      all.rows.push({
        ref: ref.name, seed, kind, snr, before, after, gain: after - before,
        beforeA, afterA, gainA: afterA - beforeA,
        gate, need: NEED[kind][String(snr)], pass: after - before >= NEED[kind][String(snr)],
        d6: flNoise > 1e-12 ? flRes / flNoise : 0,
        d6raw: flRes, d6base: flNoise,
        persist: pkNoise.meanRun > 1e-9 ? pkRes.meanRun / pkNoise.meanRun : 0,
        persistRes: pkRes.meanRun, persistBase: pkNoise.meanRun,
        kr: kurtosisRatio(resid, noise),
        ck: ck.vsRef, anom: localAnomaly(y), edge: edgeCheck(y, mix), sw: switchAnomaly(y, mix),
      });
    }
  }
}

if (!QUIET) {
  console.log('=== 降噪验收（D1~D7） ===');
  console.log(`参数：${JSON.stringify(OPTS)}；种子：${SEEDS.join(',')}`);
  console.log(`参考：${REFS.map((r) => r.name).join('、')}（各 12s，22050Hz 单声道，确认无伴奏）\n`);

  console.log('### D1 干净直通');
  console.log('| 参考 | SI-SDR 整段 | SI-SDR 活动区 | 电平偏差 | 延迟(采样) | 等长 | 直通β | 全局NSR |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const r of all.d1) {
    console.log(`| ${r.ref} | ${r.sdr.toFixed(2)} ${r.sdr >= 30 ? '✅' : '❌'} | ${r.sdrActive.toFixed(2)} | ${r.level >= 0 ? '+' : ''}${r.level.toFixed(2)}dB ${Math.abs(r.level) <= 1 ? '✅' : '❌'} | ${r.delay} ${r.delay === 0 ? '✅' : '❌'} | ${r.sameLen ? '✅' : '❌'} | ${r.stats.bypass.toFixed(2)} | ${r.stats.globalNsrDb.toFixed(1)}dB |`);
  }

  console.log('\n### D2~D5 噪声场景（提升 = 降噪后 − 混合前）');
  console.log('| 参考 | 种子 | 场景 | 混合 | 噪声门 | 新算法 | 提升(整段) | 提升(活动区) | 要求 | 达标 |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of all.rows) {
    console.log(`| ${r.ref} | ${r.seed} | ${r.kind} ${r.snr}dB | ${r.before.toFixed(2)} | ${r.gate.toFixed(2)} | ${r.after.toFixed(2)} | ${r.gain >= 0 ? '+' : ''}${r.gain.toFixed(2)} | ${r.gainA >= 0 ? '+' : ''}${r.gainA.toFixed(2)} | ≥+${r.need} | ${r.pass ? '✅' : '❌'} |`);
  }

  console.log('\n### D6 音乐噪声（1.5 倍暂作诊断线；分母 = 同一条注入噪声）');
  console.log('| 参考 | 种子 | 场景 | 残余通量峰比 | 噪声基线 | 比值 | 窄带峰持续(残余/噪声) | 持续性比 | 峭度比 |');
  console.log('|---|---|---|---|---|---|---|---|---|');
  for (const r of all.rows) {
    console.log(`| ${r.ref} | ${r.seed} | ${r.kind} ${r.snr}dB | ${r.d6raw.toFixed(2)} | ${r.d6base.toFixed(2)} | ${r.d6.toFixed(2)} ${r.d6 <= 1.5 ? '✅' : '⚠️'} | ${r.persistRes.toFixed(2)}/${r.persistBase.toFixed(2)} | ${r.persist.toFixed(2)} | ${r.kr.toFixed(2)} |`);
  }

  console.log('\n### D7 咔哒（全局最大差分比 <4；另查局部差分异常 A、首尾、处理切换点）');
  console.log('| 参考 | 种子 | 场景 | 全局Δ比 | 局部A最大值 | A>8 采样数 | 首/尾Δ比(对输入) | 首/尾A | 切换点数 | 切换点A |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of all.rows) {
    console.log(`| ${r.ref} | ${r.seed} | ${r.kind} ${r.snr}dB | ${r.ck.toFixed(2)} ${r.ck < 4 ? '✅' : '❌'} | ${r.anom.max.toFixed(1)} | ${r.anom.over8} | ${r.edge.head.toFixed(2)}/${r.edge.tail.toFixed(2)} | ${r.edge.headAnomaly.toFixed(1)}/${r.edge.tailAnomaly.toFixed(1)} | ${r.sw.switchCount} | ${r.sw.maxAnomalyAtSwitch.toFixed(1)} |`);
  }
}

const d1min = Math.min(...all.d1.map((r) => r.sdr));
const d1ActMin = Math.min(...all.d1.map((r) => r.sdrActive));
const lvlMax = Math.max(...all.d1.map((r) => Math.abs(r.level)));
const delayMax = Math.max(...all.d1.map((r) => Math.abs(r.delay)));
const lenOk = all.d1.every((r) => r.sameLen);
const d2 = all.rows.filter((r) => r.kind === 'white' && r.snr === 5);
const d3 = all.rows.filter((r) => r.kind === 'white' && r.snr === 0);
const d4 = all.rows.filter((r) => r.kind === 'white' && r.snr === -5);
const d5 = all.rows.filter((r) => r.kind === 'pink');
const min = (rs) => Math.min(...rs.map((r) => r.gain));
const d6max = Math.max(...all.rows.map((r) => r.d6));
const persistMax = Math.max(...all.rows.map((r) => r.persist));
const d7max = Math.max(...all.rows.map((r) => r.ck));
const anomMax = Math.max(...all.rows.map((r) => r.anom.max));
const swMax = Math.max(...all.rows.map((r) => r.sw.maxAnomalyAtSwitch));
const edgeMax = Math.max(...all.rows.flatMap((r) => [r.edge.head, r.edge.tail]));
const edgeAnomMax = Math.max(...all.rows.flatMap((r) => [r.edge.headAnomaly, r.edge.tailAnomaly]));
const d1pass = d1min >= 30 && lvlMax <= 1 && delayMax === 0 && lenOk;
const d25pass = all.rows.every((r) => r.pass);
const d7pass = d7max < 4 && edgeMax < 2 && swMax < 8 && anomMax < 12 && edgeAnomMax < 8;
console.log(`SUMMARY D1min=${d1min.toFixed(2)}(活动区${d1ActMin.toFixed(2)}) 电平偏差max=${lvlMax.toFixed(2)}dB 延迟max=${delayMax} 等长=${lenOk} `
  + `D2min=${min(d2).toFixed(2)} D3min=${min(d3).toFixed(2)} D4min=${min(d4).toFixed(2)} D5min(5/0/-5)=${min(d5.filter((r) => r.snr === 5)).toFixed(2)}/${min(d5.filter((r) => r.snr === 0)).toFixed(2)}/${min(d5.filter((r) => r.snr === -5)).toFixed(2)} `
  + `D6max=${d6max.toFixed(2)}(诊断线1.5) 持续性max=${persistMax.toFixed(2)} D7max=${d7max.toFixed(2)} 局部Amax=${anomMax.toFixed(1)} 切换点Amax=${swMax.toFixed(1)} 首尾Δ比max=${edgeMax.toFixed(2)} 首尾Amax=${edgeAnomMax.toFixed(1)} `
  + `=> D1=${d1pass ? 'PASS' : 'FAIL'} D2-D5=${d25pass ? 'PASS' : 'FAIL'} D7=${d7pass ? 'PASS' : 'FAIL'}`);
process.exit(d1pass && d25pass && d7pass ? 0 : 1);
