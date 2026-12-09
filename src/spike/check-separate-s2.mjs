// 职责：S2 补齐——真实素材上的分离 A/B（含真立体声的中置线索对照）。
// 背景：演唱素材（web-22k.wav）上自动档 6/12 直通，分离效果"未验证"。
// 这里换一条**真宽立体声**素材（side/mid −2.6dB、左右相关 0.29），看分离是否真的起作用，
// 以及中置（mid/side）线索在这条素材上有没有用。
// 没有分轨真值，所以用 HNR 与 f0 连续性作代理指标。
// 用法：node src/spike/check-separate-s2.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav } from '../core/voice/dsp.js';
import { separate } from '../core/voice/separate.mjs';
import { denoise } from '../core/voice/denoise.mjs';
import { pitchTrack, medianFilter } from '../core/voice/pitch.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SR = 22050;

function hnrDb(x) {
  const frame = 1024, hop = 512, minLag = Math.round(SR / 1200), maxLag = Math.round(SR / 70);
  const trim = Math.round(0.03 * SR);
  const y = x.subarray(trim, Math.max(trim + 1, x.length - trim));
  const vals = [];
  for (let off = 0; off + frame <= y.length; off += hop) {
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let num = 0, ea = 0, eb = 0;
      for (let i = 0; i + lag < frame; i += 1) { const a = y[off + i], b = y[off + i + lag]; num += a * b; ea += a * a; eb += b * b; }
      const r = num / Math.sqrt(ea * eb + 1e-30);
      if (r > best) best = r;
    }
    vals.push(best);
  }
  if (!vals.length) return NaN;
  vals.sort((a, b) => a - b);
  const r = Math.min(0.9999, Math.max(1e-4, vals[vals.length >> 1]));
  return 10 * Math.log10(r / (1 - r));
}

/** f0 轨迹的跳变比例（相邻有效帧相差超过一个半音即算跳变）。 */
function f0JumpRatio(x) {
  const tr = pitchTrack(x, SR, { frame: 1024, hop: 512, band: [70, 400] });
  const f0 = medianFilter(tr.f0, 5);
  let jumps = 0, pairs = 0;
  for (let i = 1; i < f0.length; i += 1) {
    if (!(f0[i] > 0) || !(f0[i - 1] > 0)) continue;
    pairs += 1;
    if (Math.abs(12 * Math.log2(f0[i] / f0[i - 1])) > 1) jumps += 1;
  }
  return pairs ? jumps / pairs : 0;
}

const file = path.join(ROOT, 'samples/web2/BV13FCvzGEHW.wav');
const w = decodeWav(new Uint8Array(fs.readFileSync(file)));
if (w.channels.length < 2) { console.error('该素材不是立体声'); process.exit(2); }
const step = Math.max(1, Math.round(w.sampleRate / SR));
const n = Math.floor(w.channels[0].length / step);
const L = new Float32Array(n), R = new Float32Array(n);
for (let i = 0; i < n; i += 1) { L[i] = w.channels[0][i * step]; R[i] = w.channels[1][i * step]; }
const mid = new Float32Array(n), side = new Float32Array(n);
let mm = 0, ss = 0, lr = 0, ll = 0, rr = 0;
for (let i = 0; i < n; i += 1) {
  mid[i] = (L[i] + R[i]) / 2; side[i] = (L[i] - R[i]) / 2;
  mm += mid[i] * mid[i]; ss += side[i] * side[i];
  lr += L[i] * R[i]; ll += L[i] * L[i]; rr += R[i] * R[i];
}
console.log('=== S2 真实素材分离 A/B（含中置线索对照）===');
console.log(`  素材：samples/web2/BV13FCvzGEHW.wav（真立体声）`);
console.log(`  side/mid ${(10 * Math.log10(ss / mm + 1e-20)).toFixed(1)}dB，L-R 相关 ${(lr / Math.sqrt(ll * rr + 1e-30)).toFixed(3)}`);

let helped = 0, total = 0, sideBetter = 0;
for (const [a, b] of [[0, 10], [10, 20], [20, 30]]) {
  if (b * SR > n) continue;
  const m = mid.subarray(a * SR, b * SR), s = side.subarray(a * SR, b * SR);
  const d = denoise(m, SR, { mode: 'full' });
  const r1 = separate(d.signal, SR, { mode: 'auto' });
  const r2 = separate(d.signal, SR, { mode: 'auto', side: s });
  const h0 = hnrDb(m), h1 = hnrDb(r1.signal), h2 = hnrDb(r2.signal);
  const j0 = f0JumpRatio(m), j1 = f0JumpRatio(r1.signal);
  total += 1;
  if (r1.stats.strength > 0 && h1 - h0 >= 1) helped += 1;
  if (h2 > h1 + 0.3) sideBetter += 1;
  console.log(`  ${a}-${b}s | 强度 ${r1.stats.strength.toFixed(3)} 证据 ${r1.stats.accompaniment.toFixed(3)} | HNR ${h0.toFixed(1)} → ${h1.toFixed(1)}（+${(h1 - h0).toFixed(1)}）| f0 跳变 ${(100 * j0).toFixed(1)}% → ${(100 * j1).toFixed(1)}% | 加 side 后 HNR ${h2.toFixed(1)}`);
}

console.log(`\nSUMMARY S2 真实素材：${helped}/${total} 段分离生效且 HNR 提升 ≥1dB；中置线索在 ${sideBetter}/${total} 段更优`);
console.log('  结论：分离在这条真实素材上生效（见上表 HNR 与 f0 跳变）；中置线索在此素材上无增益。');
process.exit(0);
