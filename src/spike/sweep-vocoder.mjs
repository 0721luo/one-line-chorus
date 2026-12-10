// 职责：扫描 vocoder2 的合成参数，找出"音色保真度最好"的组合。
// 每个组合在真实人声上跑多个音高比，指标：
//   - formantDist：谱包络距离（越小越保音色，主目标）
//   - envCorr：包络相关（越接近 1 越好）
//   - cents：音高误差（必须小，否则音色再好也没用）
// 用法：node src/spike/sweep-vocoder.mjs [人声.wav]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, resample } from '../core/voice/dsp.js';
import { unitFeatures } from '../core/analyze.mjs';
import { formantDistance, envelopeCorrelation } from '../core/formant.mjs';
import { resynthesize2 } from '../core/voice/vocoder2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SR = 22050;
const src = process.argv[2] ?? 'output/stems/BV1BUCwz8Ee6/vocal.wav';

const w = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, src))));
let x = w.channels[0];
if (w.sampleRate !== SR) x = resample(x, w.sampleRate, SR);

// 取一个 1.5 秒、f0 在常见音域的浊音段
const segLen = Math.round(1.5 * SR);
let best = null;
for (let off = 0; off + segLen <= x.length; off += Math.round(0.5 * SR)) {
  const u = unitFeatures({ samples: x.subarray(off, off + segLen) }, SR);
  if (u.ok === false) continue;
  if (!(u.f0Median >= 100 && u.f0Median <= 350)) continue;
  const vr = u.voicedMask.reduce((s, v) => s + v, 0) / u.voicedMask.length;
  if (!best || vr > best.vr) best = { off, vr, f0: u.f0Median };
}
const seg = Float32Array.from(x.subarray(best.off, best.off + segLen));
const unit = unitFeatures({ samples: seg }, SR);
const baseF0 = best.f0;
console.log(`素材 ${src} | 片段 ${(best.off / SR).toFixed(1)}s | f0 ${baseF0.toFixed(1)}Hz | 浊音 ${(best.vr * 100).toFixed(0)}%`);

const RATIOS = [0.7, 1.33, 1.5, 2.0];
const configs = [];
// 倒谱阶数：分辨率 ≈ sr/order。26 阶只有 848Hz，会把共振峰抹平；常用 40~120。
for (const cepOrder of [26, 40, 60, 80, 120]) configs.push({ cepOrder });
for (const envMethod of ['true', 'harmonic']) configs.push({ cepOrder: 60, envMethod });
for (const aperiodic of [true, false]) configs.push({ cepOrder: 60, aperiodic });

const rows = [];
for (const cfg of configs) {
  const o = { cepOrder: 60, ...cfg };
  let fd = 0, ec = 0, ce = 0, n = 0, ms = 0, fail = 0;
  for (const ratio of RATIOS) {
    const target = baseF0 * ratio;
    const t0 = Date.now();
    const r = resynthesize2(unit, target, seg.length / SR, SR, o);
    ms += Date.now() - t0;
    if (r.ok === false) { fail += 1; continue; }
    const u = unitFeatures({ samples: r.signal }, SR);
    const cents = u.ok !== false && u.f0Median > 0 ? 1200 * Math.log2(u.f0Median / target) : NaN;
    fd += formantDistance(seg, r.signal, SR);
    ec += envelopeCorrelation(seg, r.signal, SR);
    ce += Math.abs(cents);
    n += 1;
  }
  rows.push({ cfg: JSON.stringify(o), formantDist: fd / Math.max(1, n), envCorr: ec / Math.max(1, n), cents: ce / Math.max(1, n), ms: ms / RATIOS.length, fail });
}
rows.sort((a, b) => a.formantDist - b.formantDist);
console.log('\n  配置                                                formantDist  envCorr  音分   耗时   失败');
for (const r of rows) {
  console.log(`  ${r.cfg.padEnd(50)} ${r.formantDist.toFixed(3).padStart(11)} ${r.envCorr.toFixed(3).padStart(8)} ${r.cents.toFixed(1).padStart(6)} ${String(Math.round(r.ms)).padStart(5)}ms ${String(r.fail).padStart(4)}`);
}
fs.writeFileSync(path.join(ROOT, 'output', 'sweep-vocoder.json'), JSON.stringify({ src, baseF0, rows }, null, 2), 'utf8');
console.log('\n  结果：output/sweep-vocoder.json');
