// 职责：变调引擎的音色保真度与速度对比基准。
//
// 对**多段**真实人声分别在多个音高比下变调，测：
//   - formantDist：谱包络（共振峰）距离，越小越保音色
//   - shiftDelta：变调增量——变调输出相对**同引擎 ratio=1 输出**的包络距离，
//                 隔离"变调本身造成的损失"，避免被重合成的固有代价掩盖
//   - envCorr：包络形状相关，越接近 1 越好
//   - f0 误差：目标音高与实际测得音高的音分差
//   - RMS 比：是否保持响度
//   - 耗时
//
// 为什么必须多段平均：只挑"浊音比最高的一段"时结果在 ±10% 之间漂
// （同一份代码连测三次分别是 0.555 / 0.606 / 0.609），拿它判断改动有没有收益等于看噪声。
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

// f0 限定 100~350Hz：流行歌人声常用音域。超出范围的片段多半是八度误判
// （实测有一段锁到 521Hz），拿它做基准会把"音高误差"全测成无效值。
const segLen = Math.round(1.5 * SR);
const cand = [];
for (let off = 0; off + segLen <= x.length; off += Math.round(0.5 * SR)) {
  const seg = x.subarray(off, off + segLen);
  const u = unitFeatures({ samples: seg }, SR);
  if (u.ok === false) continue;
  if (!(u.f0Median >= 100 && u.f0Median <= 350)) continue;
  const vr = u.voicedMask.reduce((s, v) => s + v, 0) / u.voicedMask.length;
  cand.push({ off, vr, f0: u.f0Median });
}
if (!cand.length) { console.error('找不到可用片段（100~350Hz 内的浊音段）'); process.exit(1); }
cand.sort((a, b) => b.vr - a.vr);
const picked = [];
for (const c of cand) {
  if (picked.length >= 4) break;
  if (picked.some((p) => Math.abs(p.off - c.off) < 3 * SR)) continue; // 彼此隔开，避免同一句话
  picked.push(c);
}
const segs = picked.map((p) => ({ seg: Float32Array.from(x.subarray(p.off, p.off + segLen)), f0: p.f0, vr: p.vr, off: p.off }));

console.log('=== 变调引擎保真度基准 ===');
console.log(`  素材：${src}（${w.sampleRate}Hz → ${SR}Hz）`);
console.log(`  片段：${segs.length} 段 × 1.5s（${segs.map((q) => `${(q.off / SR).toFixed(0)}s/${q.f0.toFixed(0)}Hz`).join('、')}）`);
console.log(`  素材 RMS 均值 ${(segs.reduce((s, q) => s + rmsOf(q.seg), 0) / segs.length).toFixed(4)}\n`);

const fmt = (v, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : '—');

// 恒等基线：指标在该素材上的下限（同一段和自己比应当为 0）
console.log(`  恒等基线：formantDist ${fmt(formantDistance(segs[0].seg, segs[0].seg, SR))}（指标下限）`);

const acc = new Map(); // key: engine|ratio → 累加器
const bump = (engine, ratio, k, v) => {
  const key = `${engine}|${ratio}`;
  if (!acc.has(key)) acc.set(key, { engine, ratio });
  const o = acc.get(key);
  if (Number.isFinite(v)) { o[`${k}_sum`] = (o[`${k}_sum`] ?? 0) + v; o[`${k}_n`] = (o[`${k}_n`] ?? 0) + 1; }
};

for (const S of segs) {
  const seg = S.seg;
  const segRms = rmsOf(seg);
  const u0 = unitFeatures({ samples: seg }, SR);

  // 参照产物：ratio=1 的输出，用来算"变调增量"
  const refs = {};
  const r1 = resynthesize2(u0, S.f0, seg.length / SR, SR, {});
  if (r1.ok !== false) refs.vocoder2 = r1.signal;
  const f1 = formantShift(seg, SR, { ratio: 1 });
  if (f1.ok) refs.formantvoc = f1.signal;

  for (const ratio of ratios) {
    const target = S.f0 * ratio;
    const label = ratio.toFixed(2);

    // formantvoc
    let t0 = Date.now();
    const nv = formantShift(seg, SR, { ratio });
    bump('formantvoc', label, 'ms', Date.now() - t0);
    if (nv.ok) {
      const u = unitFeatures({ samples: nv.signal }, SR);
      bump('formantvoc', label, 'formantDist', formantDistance(seg, nv.signal, SR));
      if (refs.formantvoc) bump('formantvoc', label, 'shiftDelta', formantDistance(refs.formantvoc, nv.signal, SR));
      bump('formantvoc', label, 'envCorr', envelopeCorrelation(seg, nv.signal, SR));
      if (u.ok !== false && u.f0Median > 0) bump('formantvoc', label, 'cents', Math.abs(1200 * Math.log2(u.f0Median / target)));
      bump('formantvoc', label, 'rmsRatio', rmsOf(nv.signal) / segRms);
    } else { bump('formantvoc', label, 'fail', 1); }

    // vocoder2
    t0 = Date.now();
    const v2 = resynthesize2(u0, target, seg.length / SR, SR, {});
    bump('vocoder2', label, 'ms', Date.now() - t0);
    if (v2.ok) {
      const u = unitFeatures({ samples: v2.signal }, SR);
      bump('vocoder2', label, 'formantDist', formantDistance(seg, v2.signal, SR));
      if (refs.vocoder2) bump('vocoder2', label, 'shiftDelta', formantDistance(refs.vocoder2, v2.signal, SR));
      bump('vocoder2', label, 'envCorr', envelopeCorrelation(seg, v2.signal, SR));
      if (u.ok !== false && u.f0Median > 0) bump('vocoder2', label, 'cents', Math.abs(1200 * Math.log2(u.f0Median / target)));
      bump('vocoder2', label, 'rmsRatio', rmsOf(v2.signal) / segRms);
    } else { bump('vocoder2', label, 'fail', 1); }
  }
}

const rowOf = (o, k) => (o[`${k}_n`] ? o[`${k}_sum`] / o[`${k}_n`] : NaN);
const rows = [...acc.values()].map((o) => ({
  engine: o.engine, ratio: o.ratio, samples: o.formantDist_n ?? 0,
  formantDist: rowOf(o, 'formantDist'), shiftDelta: rowOf(o, 'shiftDelta'),
  envCorr: rowOf(o, 'envCorr'), cents: rowOf(o, 'cents'),
  rmsRatio: rowOf(o, 'rmsRatio'), ms: rowOf(o, 'ms'),
}));

console.log('\n  引擎        音高比   formantDist  变调增量   envCorr   音分误差   RMS比   耗时   样本');
for (const r of rows) {
  console.log(`  ${r.engine.padEnd(11)} ${r.ratio.padEnd(7)} ${fmt(r.formantDist).padStart(11)} ${fmt(r.shiftDelta).padStart(9)} ${fmt(r.envCorr).padStart(9)} ${fmt(r.cents, 1).padStart(9)} ${fmt(r.rmsRatio, 2).padStart(7)} ${String(Math.round(r.ms)).padStart(5)}ms ${String(r.samples).padStart(5)}`);
}

// 汇总：只统计非恒等音高比（ratio=1 的"变调增量"按定义为 0，混进来会稀释）
const nonId = rows.filter((r) => Math.abs(Number(r.ratio) - 1) > 1e-6);
for (const eng of ['formantvoc', 'vocoder2']) {
  const sub = nonId.filter((r) => r.engine === eng && r.samples > 0);
  if (!sub.length) continue;
  const avg = (k) => sub.reduce((s, r) => s + r[k], 0) / sub.length;
  console.log(`\n  ${eng} 平均：formantDist ${fmt(avg('formantDist'))}，变调增量 ${fmt(avg('shiftDelta'))}，envCorr ${fmt(avg('envCorr'))}，|音分| ${fmt(avg('cents'), 1)}，耗时 ${avg('ms').toFixed(0)}ms`);
}

fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'output', 'bench-shift.json'), JSON.stringify({
  src, segments: segs.map((q) => ({ offSec: +(q.off / SR).toFixed(2), f0: +q.f0.toFixed(1), voiced: +q.vr.toFixed(2) })), rows,
}, null, 2), 'utf8');
console.log('\n  结果：output/bench-shift.json');
