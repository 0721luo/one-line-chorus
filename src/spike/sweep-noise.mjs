// 职责：扫描 vocoder2 的噪声支路配平系数，看 HNR（音色门禁最紧的一项）有没有余量。
// HNR 是四项里最接近门限的（超限量 -0.029），噪声支路多一点就少一点周期性。
// 用法：node src/spike/sweep-noise.mjs
// 注意：改 noiseScale 只影响合成，不影响回归口径；结果以 check-timbre-gate 为准。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, resample } from '../core/voice/dsp.js';
import { unitFeatures } from '../core/analyze.mjs';
import { formantDistance } from '../core/formant.mjs';
import { resynthesize2 } from '../core/voice/vocoder2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SR = 22050;

// 统计"周期性"的简易 HNR 代理：归一化自相关在基音周期处的最大值
function hnrProxy(x, sr, f0) {
  const lag = Math.round(sr / f0);
  if (!(lag > 1) || lag >= x.length) return NaN;
  const n = x.length - lag;
  let corr = 0, ea = 0, eb = 0;
  for (let i = 0; i < n; i += 1) { corr += x[i] * x[i + lag]; ea += x[i] * x[i]; eb += x[i + lag] * x[i + lag]; }
  const r = corr / Math.sqrt(ea * eb + 1e-30);
  return 10 * Math.log10(Math.max(1e-6, r * r) / Math.max(1e-6, 1 - r * r));
}

const w = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, 'output/stems/BV1BUCwz8Ee6/vocal.wav'))));
let x = w.channels[0];
if (w.sampleRate !== SR) x = resample(x, w.sampleRate, SR);

const segLen = Math.round(1.2 * SR);
const segs = [];
for (let off = 0; off + segLen <= x.length && segs.length < 4; off += Math.round(3 * SR)) {
  const seg = x.subarray(off, off + segLen);
  const u = unitFeatures({ samples: seg }, SR);
  if (u.ok === false) continue;
  if (!(u.f0Median >= 100 && u.f0Median <= 360)) continue;
  const vr = u.voicedMask.reduce((s, v) => s + v, 0) / u.voicedMask.length;
  if (vr < 0.5) continue;
  segs.push({ seg: Float32Array.from(seg), unit: u, f0: u.f0Median });
}
if (!segs.length) { console.error('找不到测试片段'); process.exit(1); }

console.log('=== 噪声支路配平扫描 ===');
console.log('  系数    formantDist   HNR代理(dB)   耗时');
for (const s of [0.7, 0.85, 1.0, 1.15, 1.3]) {
  let fd = 0, hn = 0, ms = 0, n = 0;
  for (const { seg, unit, f0 } of segs) {
    for (const r of [1.0, 1.33, 1.5]) {
      const t0 = Date.now();
      const o = resynthesize2(unit, f0 * r, seg.length / SR, SR, { noiseScale: s });
      ms += Date.now() - t0;
      if (o.ok === false) continue;
      fd += formantDistance(seg, o.signal, SR);
      const h = hnrProxy(o.signal, SR, f0 * r);
      if (Number.isFinite(h)) hn += h;
      n += 1;
    }
  }
  console.log(`  ${String(s).padEnd(6)} ${(fd / n).toFixed(3).padStart(12)} ${(hn / n).toFixed(2).padStart(13)} ${String(Math.round(ms / n)).padStart(6)}ms`);
}
