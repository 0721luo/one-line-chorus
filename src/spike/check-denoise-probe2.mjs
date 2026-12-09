// 探针：web2 的干净访谈参考（时长、采样率、能量轮廓、是否有静音段）。
import fs from 'node:fs';
import path from 'node:path';
import { decodeWav } from '../core/voice/dsp.js';
import { ROOT, SR } from './check-denoise-harness.mjs';

const db = (v) => 20 * Math.log10(v + 1e-12);
for (const name of ['clean-interview.wav', 'clean-interview2.wav', 'street-noisy.wav', 'street-loud.wav', 'song-accomp.wav']) {
  const p = path.join(ROOT, 'samples/web2', name);
  const w = decodeWav(new Uint8Array(fs.readFileSync(p)));
  const x = w.channels[0];
  const N = Math.round(0.02 * w.sampleRate);
  const fr = [];
  for (let t = 0; t + N <= x.length; t += N) {
    let e = 0;
    for (let i = t; i < t + N; i += 1) e += x[i] * x[i];
    fr.push(Math.sqrt(e / N));
  }
  const s = Array.from(fr).sort((a, b) => a - b);
  const q = (f) => db(s[Math.floor(fr.length * f)]);
  console.log(`\n${name}: sr=${w.sampleRate} ch=${w.channels.length} len=${x.length} (${(x.length / w.sampleRate).toFixed(2)}s)`);
  console.log(`  RMS 分位 dBFS: q01=${q(0.01).toFixed(1)} q05=${q(0.05).toFixed(1)} q10=${q(0.1).toFixed(1)} q25=${q(0.25).toFixed(1)} q50=${q(0.5).toFixed(1)} q75=${q(0.75).toFixed(1)} q95=${q(0.95).toFixed(1)}`);
  let line = '';
  for (let t = 0; t < fr.length; t += 25) line += `${(t * 0.02).toFixed(1)}s:${db(Math.max(...fr.slice(t, t + 25))).toFixed(0)} `;
  console.log(`  每 0.5s 峰值 RMS: ${line}`);
}
