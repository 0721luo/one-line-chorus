// 变调代价曲线：同一批干净浊音片段上，包络距离随变调比怎么走。
// 目的：判断"升调/降调是不是一样贵"，以及代价是线性的还是有拐点。
// 用法：node src/spike/shift-cost-curve.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, resample } from '../core/voice/dsp.js';
import { unitFeatures } from '../core/analyze.mjs';
import { formantDistance } from '../core/formant.mjs';
import { resynthesize2 } from '../core/voice/vocoder2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SR = 44100;
const SEG_SEC = 0.5;

const w = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, 'output/stems/BV1BUCwz8Ee6/vocal.wav'))));
let x = w.channels[0];
if (w.sampleRate !== SR) x = resample(x, w.sampleRate, SR);

// 取浊音占比最高的若干段：清音是 1:1 拷贝，混进来会稀释变调代价
const segLen = Math.round(SEG_SEC * SR);
const cands = [];
for (let off = 0; off + segLen <= x.length; off += Math.round(0.25 * SR)) {
  const s = Float32Array.from(x.subarray(off, off + segLen));
  const u = unitFeatures({ samples: s }, SR);
  if (u.ok === false) continue;
  const vr = u.voicedMask.reduce((a, b) => a + b, 0) / u.voicedMask.length;
  if (vr < 0.6) continue; // 只留干净浊音
  cands.push({ s, u, vr, f0: u.f0Median });
}
cands.sort((a, b) => b.vr - a.vr);
const segs = cands.slice(0, 6);
if (!segs.length) { console.error('没有满足浊音占比 ≥ 0.6 的片段'); process.exit(1); }
console.log(`片段 ${segs.length} 段（浊音占比 ${segs.map((c) => c.vr.toFixed(2)).join('/')}），每段 ${SEG_SEC}s\n`);

const ratios = [0.5, 0.667, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 2.0];
const rows = [];
for (const r of ratios) {
  let d = 0, n = 0;
  for (const q of segs) {
    const o = resynthesize2(q.u, q.f0 * r, q.s.length / SR, SR, {});
    if (o.ok === false) continue;
    d += formantDistance(q.s, o.signal, SR); n += 1;
  }
  rows.push({ ratio: r, dist: n ? d / n : null, n });
}
const base = rows.find((r) => r.ratio === 1.0)?.dist ?? 0;
console.log('变调比   包络距离   相对恒等的增量   半音');
for (const r of rows) {
  const semi = r.ratio ? 12 * Math.log2(r.ratio) : 0;
  const inc = r.dist == null ? null : r.dist - base;
  console.log(
    String(r.ratio).padEnd(8),
    (r.dist == null ? '失败' : r.dist.toFixed(3)).padStart(8),
    (inc == null ? '-' : (inc >= 0 ? '+' : '') + inc.toFixed(3)).padStart(14),
    semi.toFixed(0).padStart(6)
  );
}
fs.writeFileSync(path.join(ROOT, 'output/shift-cost-curve.json'), JSON.stringify({ segs: segs.length, rows }, null, 1), 'utf8');
