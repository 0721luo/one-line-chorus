// 一次性验证 vocoder2 的两处索引改动的各自影响。
// 为什么要单独写：这两处（f0 帧索引、清浊边界网格）我改的过程中分批测过，
// 但每次挑的片段不一样，结论互相矛盾（0.055 / 0.225 / 0.054 都出现过）。
// 这里固定同一批片段，分别测四种组合，避免"换素材换结论"。
//
// 用法：
//   node src/spike/ab-vocoder-index.mjs              # 当前代码
//   VOC_MODE=f0only   node src/spike/ab-vocoder-index.mjs   # 只回退 f0 索引
//   VOC_MODE=runsonly node src/spike/ab-vocoder-index.mjs   # 只回退清浊边界
//   VOC_MODE=old      node src/spike/ab-vocoder-index.mjs   # 两处都回退
//
// 原理：把模块源码按需改写后写到临时文件再 import，不污染仓库里的文件。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, resample } from '../core/voice/dsp.js';
import { unitFeatures } from '../core/analyze.mjs';
import { formantDistance } from '../core/formant.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SR = 44100;
const MODE = process.env.VOC_MODE ?? 'fix';

const w = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, 'samples/tigers/.stems-dfd56768/vocal.wav'))));
let x = w.channels[0];
if (w.sampleRate !== SR) x = resample(x, w.sampleRate, SR);

const segLen = Math.round(1.0 * SR);
const cands = [];
for (let off = 0; off + segLen <= x.length; off += Math.round(1.5 * SR)) {
  const s = Float32Array.from(x.subarray(off, off + segLen));
  const u = unitFeatures({ samples: s }, SR);
  if (u.ok === false) continue;
  const vr = u.voicedMask.reduce((a, b) => a + b, 0) / u.voicedMask.length;
  cands.push({ s, u, f0: u.f0Median, vr, t: off / SR });
}
cands.sort((a, b) => b.vr - a.vr);
const top = cands.slice(0, 4);
if (!top.length) { console.error('没有可用片段'); process.exit(1); }
console.log('片段：', top.map((c) => `t=${c.t.toFixed(0)}s vr=${c.vr.toFixed(2)} f0=${c.f0.toFixed(0)}`).join(' | '));

const SRC_PATH = path.join(ROOT, 'src/core/voice/vocoder2.mjs');
const revertF0 = MODE === 'old' || MODE === 'f0only';
const revertRuns = MODE === 'old' || MODE === 'runsonly';

let resynthesize2;
if (!revertF0 && !revertRuns) {
  ({ resynthesize2 } = await import('../core/voice/vocoder2.mjs'));
} else {
  let src = fs.readFileSync(SRC_PATH, 'utf8');
  if (revertF0) {
    src = src.replace(
      'const si = Math.max(0, Math.min(Math.round((srcCenter - HOP / 2) / HOP), nSrc - 1));',
      'const si = Math.max(0, Math.min(Math.floor((srcCenter - FRAME / 2) / HOP), nSrc - 1));'
    );
  }
  if (revertRuns) {
    src = src
      .replace('const n = mask ? mask.length : Math.ceil(x.length / ANALYSIS_HOP);', 'const n = mask ? mask.length : Math.ceil(x.length / HOP);')
      .replace('const N = x.length, half = ANALYSIS_FRAME / 2;', 'const N = x.length, half = FRAME / 2;')
      .replace(/f0 \* ANALYSIS_HOP \+ half/g, 'f0 * HOP + half')
      .replace(/f1 \* ANALYSIS_HOP \+ half/g, 'f1 * HOP + half');
  }
  const tmp = path.join(ROOT, 'src/core/voice/.tmp-abc.mjs');
  fs.writeFileSync(tmp, src, 'utf8');
  const mod = await import('../core/voice/.tmp-abc.mjs');
  resynthesize2 = mod.resynthesize2;
  fs.unlinkSync(tmp);
}

for (const r of [1.0, 1.5]) {
  let d = 0, n = 0, fail = 0;
  for (const q of top) {
    const o = resynthesize2(q.u, q.f0 * r, q.s.length / SR, SR, {});
    if (o.ok === false) { fail += 1; continue; }
    d += formantDistance(q.s, o.signal, SR); n += 1;
  }
  console.log(`  mode=${MODE.padEnd(8)} ratio ${r}  包络距离 ${n ? (d / n).toFixed(3) : '失败'}  (n=${n}${fail ? `, 失败 ${fail}` : ''})`);
}
