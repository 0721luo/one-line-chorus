// 临时诊断：合成素材单元的掩码结构（决定原样拷贝是否会碰到回归路径）。
import fs from 'node:fs';
import path from 'node:path';
import { decodeWav } from '../src/core/voice/dsp.js';
import { segmentTake } from '../src/core/analyze.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SR = 22050;
const truth = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/test/truth.json'), 'utf8'));
for (const take of truth.takes.slice(0, 2)) {
  const x = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, take.file)))).channels[0];
  const seg = segmentTake(x, SR, { takeId: take.id, expectedCount: 8, boundaries: truth.boundaries });
  if (seg.ok === false) { console.log(take.id, '切分失败', seg.code, seg.message); continue; }
  for (const [i, u] of seg.units.entries()) {
    const n = u.voicedMask.length;
    let runs = '', prev = -1, start = 0;
    for (let t = 0; t <= n; t += 1) {
      const v = t < n ? u.voicedMask[t] : -1;
      if (v !== prev) {
        if (prev >= 0) runs += `${prev ? 'V' : 'u'}[${(start * 256 / SR * 1000).toFixed(0)}-${(t * 256 / SR * 1000).toFixed(0)}] `;
        prev = v; start = t;
      }
    }
    const tr = [...u.transientMask].map((v, t) => v ? (t * 256 / SR * 1000).toFixed(0) : -1).filter(v => v >= 0);
    console.log(`${take.id} 单元${i} (${(u.samples.length / SR * 1000).toFixed(0)}ms, f0 ${u.f0Median.toFixed(1)}): ${runs} | 瞬态 ${tr.join(',') || '无'}`);
  }
}
