// 职责：变调引擎的音色保真度与速度对比基准。
// 对同一段真实人声，分别用不同引擎在多个音高比下变调，测：
//   - formantDist：谱包络（共振峰）距离，越小越保音色
//   - envCorr：包络形状相关，越接近 1 越好
//   - f0 误差：目标音高与实际测得音高的音分差
//   - RMS 比：是否保持响度
//   - 耗时
// 并给出一个"恒等"基线（不变调直接测），代表指标下限。
//
// 用法：node src/spike/bench-shift.mjs [人声.wav] [--ratios 0.7,1,1.33,1.5,2]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, resample } from '../core/voice/dsp.js';
import { unitFeatures } from '../core/analyze.mjs';
import { formantDistance, envelopeCorrelation, rmsOf } from '../core/formant.mjs';
import { formantShift } from '../core/voice/formantvoc.mjs';
import { resynthesize2 } from '../core/voice/vocoder2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    o[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return o;
}
const args = parseArgs(process.argv.slice(2));
const src = args.src ?? process.argv[2] ?? 'output/stems/BV1BUCwz8Ee6/vocal.wav';
const ratios = String(args.ratios ?? '0.7,1,1.33,1.5,2').split(',').map(Number);
const SR = 22050;

const w = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, src))));
let x = w.channels[0];
if (w.sampleRate !== SR) x = resample(x, w.sampleRate, SR);

// 找一个浊音充分、时长 1.5 秒的片段做基准（用固定步长扫描，取浊音比最高的一段）。
// f0 限定在 100~350Hz：这是流行歌曲人声的常用音域。超出范围的片段多半是八度误判
// （实测有一段落锁到 521Hz），拿它做基准会把"音高误差"全部测成无效值。
const segLen = Math.round(1.5 * SR);
let best = null;
for (let off = 0; off + segLen <= x.length; off += Math.round(0.5 * SR)) {
  const seg = x.subarray(off, off + segLen);
  const u = unitFeatures({ samples: seg }, SR);
  if (u.ok === false) continue;
  if (!(u.f0Median >= 100 && u.f0Median <= 350)) continue;
  const vr = u.voicedMask.reduce((s, v) => s + v, 0) / u.voicedMask.length;
  if (!best || vr > best.vr) best = { off, vr, f0: u.f0Median };
}
if (!best) { console.error('找不到可用片段（100~350Hz 内的浊音段）'); process.exit(1); }
const seg = Float32Array.from(x.subarray(best.off, best.off + segLen));
const baseF0 = best.f0;
const segRms = rmsOf(seg);

console.log('=== 变调引擎保真度基准 ===');
console.log(`  素材：${src}（${w.sampleRate}Hz → ${SR}Hz）`);
console.log(`  片段：${(best.off / SR).toFixed(2)}s 起，1.5s，浊音比 ${(best.vr * 100).toFixed(0)}%，源 f0 ${baseF0.toFixed(1)}Hz`);
console.log(`  RMS ${segRms.toFixed(4)}\n`);

const fmt = (v, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : '—');

// 恒等基线：指标在该素材上的下限
const idF = formantDistance(seg, seg, SR);
const idC = envelopeCorrelation(seg, seg, SR);
console.log(`  恒等基线：formantDist ${fmt(idF)}（指标下限），envCorr ${fmt(idC)}`);

// 参照产物：两个引擎在 ratio=1 时的输出。
// 直接用"相对于源"的距离会被重合成的固有代价主导（实测 ratio=1 时就有 0.53），
// 变调本身的影响反而看不出来。所以再报一个"变调增量"——
// 变调输出相对**同引擎 ratio=1 输出**的包络距离，这才真正衡量"变调是否伤了音色"。
const refs = {};
{
  const u0 = unitFeatures({ samples: seg }, SR);
  const r1 = resynthesize2(u0, baseF0, seg.length / SR, SR, {});
  if (r1.ok !== false) refs.vocoder2 = r1.signal;
  const f1 = formantShift(seg, SR, { ratio: 1 });
  if (f1.ok) refs.formantvoc = f1.signal;
}

const rows = [];
for (const ratio of ratios) {
  const target = baseF0 * ratio;
  const label = ratio.toFixed(2);

  // 新引擎
  let t0 = Date.now();
  const nv = formantShift(seg, SR, { ratio });
  const nvMs = Date.now() - t0;
  if (nv.ok) {
    const u = unitFeatures({ samples: nv.signal }, SR);
    const cents = u.ok !== false && u.f0Median > 0 ? 1200 * Math.log2(u.f0Median / target) : NaN;
    rows.push({
      engine: 'formantvoc', ratio: label, ms: nvMs,
      formantDist: formantDistance(seg, nv.signal, SR),
      shiftDelta: refs.formantvoc ? formantDistance(refs.formantvoc, nv.signal, SR) : NaN,
      envCorr: envelopeCorrelation(seg, nv.signal, SR),
      cents, rmsRatio: rmsOf(nv.signal) / segRms,
    });
  } else {
    rows.push({ engine: 'formantvoc', ratio: label, ms: nvMs, err: nv.code });
  }

  // 现有引擎（vocoder2 需要单元特征）
  t0 = Date.now();
  const u0 = unitFeatures({ samples: seg }, SR);
  const v2 = resynthesize2(u0, target, seg.length / SR, SR, {});
  const v2Ms = Date.now() - t0;
  if (v2.ok) {
    const u = unitFeatures({ samples: v2.signal }, SR);
    const cents = u.ok !== false && u.f0Median > 0 ? 1200 * Math.log2(u.f0Median / target) : NaN;
    rows.push({
      engine: 'vocoder2', ratio: label, ms: v2Ms,
      formantDist: formantDistance(seg, v2.signal, SR),
      shiftDelta: refs.vocoder2 ? formantDistance(refs.vocoder2, v2.signal, SR) : NaN,
      envCorr: envelopeCorrelation(seg, v2.signal, SR),
      cents, rmsRatio: rmsOf(v2.signal) / segRms,
    });
  } else {
    rows.push({ engine: 'vocoder2', ratio: label, ms: v2Ms, err: v2.code });
  }
}

console.log('\n  引擎        音高比   formantDist  变调增量   envCorr   音分误差   RMS比   耗时');
for (const r of rows) {
  if (r.err) { console.log(`  ${r.engine.padEnd(11)} ${r.ratio.padEnd(7)} 失败：${r.err}`); continue; }
  console.log(`  ${r.engine.padEnd(11)} ${r.ratio.padEnd(7)} ${fmt(r.formantDist).padStart(11)} ${fmt(r.shiftDelta).padStart(9)} ${fmt(r.envCorr).padStart(9)} ${fmt(r.cents, 1).padStart(9)} ${fmt(r.rmsRatio, 2).padStart(7)} ${String(r.ms).padStart(6)}ms`);
}

// 汇总：只统计非恒等音高比
const nonId = rows.filter((r) => !r.err && Math.abs(Number(r.ratio) - 1) > 1e-6);
for (const eng of ['formantvoc', 'vocoder2']) {
  const sub = nonId.filter((r) => r.engine === eng);
  if (!sub.length) continue;
  const avg = (k) => sub.reduce((s, r) => s + r[k], 0) / sub.length;
  console.log(`\n  ${eng} 平均：formantDist ${fmt(avg('formantDist'))}，envCorr ${fmt(avg('envCorr'))}，|音分误差| ${fmt(sub.reduce((s, r) => s + Math.abs(r.cents), 0) / sub.length, 1)}，耗时 ${(sub.reduce((s, r) => s + r.ms, 0) / sub.length).toFixed(0)}ms/次`);
}

fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'output', 'bench-shift.json'), JSON.stringify({ src, baseF0, segRms, identity: { formantDist: idF, envCorr: idC }, rows }, null, 2), 'utf8');
console.log('\n  结果：output/bench-shift.json');
