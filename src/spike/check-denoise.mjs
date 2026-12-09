// 职责：嘈杂环境分离测试——干净人声 + 可控噪声（白噪/粉噪）→ 降噪 → 与干净参考比 SI-SDR。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav } from '../core/voice/dsp.js';
import { denoise } from '../core/voice/denoise.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SR = 22050;

const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];
const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
const db = (v) => 10 * Math.log10(v + 1e-20);

/** SI-SDR（scale-invariant SDR）。 */
function siSdr(est, ref) {
  let dot = 0, rr = 0;
  const n = Math.min(est.length, ref.length);
  for (let i = 0; i < n; i += 1) { dot += est[i] * ref[i]; rr += ref[i] * ref[i]; }
  const a = rr > 0 ? dot / rr : 0;
  let eTarget = 0, eNoise = 0;
  for (let i = 0; i < n; i += 1) {
    const t = a * ref[i];
    eTarget += t * t;
    const e = est[i] - t;
    eNoise += e * e;
  }
  return db(eTarget / Math.max(1e-20, eNoise));
}

function whiteNoise(n, seed = 7) {
  const x = new Float32Array(n);
  let s = seed;
  const r = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff - 0.5; };
  for (let i = 0; i < n; i += 1) x[i] = r();
  return x;
}

function pinkNoise(n, seed = 11) {
  const w = whiteNoise(n, seed), x = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < n; i += 1) {
    b0 = 0.99765 * b0 + w[i] * 0.0990460;
    b1 = 0.96300 * b1 + w[i] * 0.2965164;
    b2 = 0.57000 * b2 + w[i] * 1.0526913;
    x[i] = b0 + b1 + b2 + w[i] * 0.1848;
  }
  const g = rms(x);
  for (let i = 0; i < n; i += 1) x[i] /= Math.max(1e-9, g);
  return x;
}

console.log('=== 嘈杂环境分离测试（SI-SDR） ===');
const clean = load(path.join(ROOT, 'samples/web/seg-48-54.wav'));
const seg = clean.subarray(0, Math.round(3 * SR));
const refRms = rms(seg);

for (const noiseKind of ['white', 'pink']) {
  for (const snrTarget of [5, 0, -5]) {
    const noise = noiseKind === 'white' ? whiteNoise(seg.length) : pinkNoise(seg.length);
    // 把噪声缩放到目标 SNR
    const noiseScale = refRms / (rms(noise) * 10 ** (snrTarget / 20));
    const mix = new Float32Array(seg.length);
    for (let i = 0; i < seg.length; i += 1) mix[i] = seg[i] + noise[i] * noiseScale;
    const d = denoise(mix, SR);
    if (d.ok === false) { console.log('降噪失败', d.message); continue; }
    const before = siSdr(mix, seg);
    const after = siSdr(d.signal, seg);
    console.log(`  ${noiseKind} 噪声，目标 SNR ${snrTarget}dB：混合 ${before.toFixed(1)}dB → 降噪 ${after.toFixed(1)}dB（提升 ${(after - before).toFixed(1)}dB）`);
  }
}
