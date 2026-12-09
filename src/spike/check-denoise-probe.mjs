// 一次性探针：看干净源的静音分布与能量轮廓，决定噪声估计的初始窗口。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav } from '../core/voice/dsp.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SR = 22050;
const clean = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, 'samples/web/seg-48-54.wav'))));
console.log('sr', clean.sampleRate, 'ch', clean.channels.length, 'len', clean.channels[0].length, 'sec', (clean.channels[0].length / clean.sampleRate).toFixed(2));
const x = clean.channels[0];
const N = Math.round(0.02 * SR);
const fr = [];
for (let t = 0; t + N <= x.length; t += N) {
  let e = 0;
  for (let i = t; i < t + N; i += 1) e += x[i] * x[i];
  fr.push(Math.sqrt(e / N));
}
const sorted = Array.from(fr).sort((a, b) => a - b);
const db = (v) => 20 * Math.log10(v + 1e-12);
console.log('frames(20ms)', fr.length);
for (const q of [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99]) {
  console.log(`  q${q}`, db(sorted[Math.floor(fr.length * q)]).toFixed(1), 'dBFS');
}
// 逐 0.25s 打印能量，看有没有静音段
let line = '';
for (let t = 0; t < fr.length; t += 12) {
  const v = Math.max(...fr.slice(t, t + 12));
  line += `${(t * 0.02).toFixed(2)}s:${db(v).toFixed(0)} `;
}
console.log('能量轮廓(每0.24s峰值RMS dBFS):\n', line);
// 前 3 秒的包络（测试只用前 3 秒）
console.log('前3秒 20ms RMS(dBFS):');
let s = '';
for (let t = 0; t < Math.min(fr.length, 150); t += 1) s += `${db(fr[t]).toFixed(0)} `;
console.log(s);
