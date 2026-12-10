// 职责：把"源-滤波重合成（vocoder2）"与"TD-PSOLA"放在同一批片段上做客观对照。
//
// 为什么要这个脚本：任务要求参考 GitHub 上成熟的音高变换方案（WORLD / PSOLA / phase vocoder）。
// 相位声码器路线已经实测否决（formantvoc.mjs，shiftDelta 0.62~1.00 vs 本方案 0.14~0.18）；
// 这里补上 PSOLA 这条经典路线的实测数据，让"为什么选源-滤波重合成"有据可查。
//
// 用法：node src/spike/compare-engines.mjs [--stems output/stems/BV1BUCwz8Ee6] [--n 6]
//
// 输出：每个片段在 ratio = 1 / 1.33 / 1.5 下的谱包络距离（越小越保音色）与耗时。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav } from '../core/voice/dsp.js';
import { unitFeatures } from '../core/analyze.mjs';
import { formantDistance } from '../core/formant.mjs';
import { resynthesize2 } from '../core/voice/vocoder2.mjs';
import { psolaShift } from '../core/voice/psola.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const argv = process.argv.slice(2);
const argOf = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const stems = argOf('--stems', 'output/stems/BV1BUCwz8Ee6');
const wantN = Number(argOf('--n', 6));
const SR = 44100;

const wavPath = path.join(ROOT, stems, 'vocal.wav');
const w = decodeWav(new Uint8Array(fs.readFileSync(wavPath)));
const x = w.channels[0];
const sr = w.sampleRate;

// 选片段：1 秒、浊音占比 > 0.85（只看元音，避开拓开"清音是 1:1 拷贝"这个免费分）
const segLen = Math.round(1.0 * sr);
const segs = [];
for (let off = 0; off + segLen <= x.length && segs.length < wantN; off += Math.round(2 * sr)) {
  const s = Float32Array.from(x.subarray(off, off + segLen));
  const u = unitFeatures({ samples: s }, sr);
  if (u.ok === false) continue;
  const vr = u.voicedMask.reduce((a, b) => a + b, 0) / u.voicedMask.length;
  if (vr < 0.85) continue;
  segs.push({ s, u, f0: u.f0Median, t: off / sr });
}
if (!segs.length) {
  console.error('没有找到浊音占比 > 0.85 的 1 秒片段');
  process.exit(1);
}

const ENGINES = [
  ['vocoder2(源-滤波)', (u, hz, dur) => resynthesize2(u, hz, dur, sr, {})],
  ['PSOLA(时域)',      (u, hz, dur) => psolaShift(u, hz, dur, sr, {})],
];
const RATIOS = [1.0, 1.33, 1.5];

console.log(`片段 ${segs.length} 段（1 秒、浊音占比>0.85）  采样率 ${sr}Hz  源 ${path.basename(stems)}`);
const table = {};
for (const [name, fn] of ENGINES) {
  for (const r of RATIOS) {
    let d = 0, n = 0, ms = 0, fail = 0;
    for (const q of segs) {
      const t0 = Date.now();
      const o = fn(q.u, q.f0 * r, q.s.length / sr);
      ms += Date.now() - t0;
      if (!o || o.ok === false || !o.signal) { fail += 1; continue; }
      // ratio=1 时输出应当≈输入，这时距离反映的是"重合成本身的代价"
      d += formantDistance(q.s, o.signal, sr);
      n += 1;
    }
    table[`${name}|${r}`] = {
      dist: n ? +(d / n).toFixed(3) : null,
      msPerSec: n ? Math.round(ms / n) : null,
      fail,
    };
  }
}

console.log('\n  引擎                 移调   包络距离   每 1 秒耗时');
for (const [name] of ENGINES) {
  for (const r of RATIOS) {
    const v = table[`${name}|${r}`];
    console.log(
      `  ${name.padEnd(18)} ×${String(r).padEnd(5)} ${String(v.dist ?? '失败').padStart(8)} ${String(v.msPerSec ?? '-').padStart(9)}ms${v.fail ? `  (失败 ${v.fail})` : ''}`
    );
  }
}

// 结论：ratio=1 那一行是"重合成代价"，ratio>1 与它的差才是"变调损伤"
const base = table['vocoder2(源-滤波)|1'];
const ps = table['PSOLA(时域)|1'];
console.log('\n  说明：ratio=1 这一行是"分析-重合成本身的代价"（理想应接近 0），');
console.log('        与更高 ratio 之间的增量才是"变调造成"的损伤。');
if (base && base.dist != null && ps && ps.dist != null) {
  console.log(`        本例：vocoder2 ${base.dist}，PSOLA ${ps.dist}。`);
}

const outPath = path.join(ROOT, 'output', 'compare-engines.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ stems, sampleRate: sr, segments: segs.length, table }, null, 2), 'utf8');
console.log(`\n报告：${path.relative(ROOT, outPath)}`);
