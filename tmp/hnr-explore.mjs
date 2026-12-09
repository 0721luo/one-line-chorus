// 临时实验：在真实歌曲片段上扫参数，看 HNR 提升怎么变；顺带看合成集 S1/S3（不属于交付物）。
import fs from 'node:fs';
import { decodeWav } from '../src/core/voice/dsp.js';
import { separate } from '../src/core/voice/separate.mjs';
import { hnr, siSdr } from '../src/spike/check-separate.mjs';
import { buildMixes, buildCleanVocals } from '../src/spike/build-mix.mjs';

const SR = 22050;
const song = decodeWav(new Uint8Array(fs.readFileSync('samples/web/web-22k.wav'))).channels[0];
const starts = [2, 12, 22, 32, 42, 52];
const segs = starts.map((s) => song.subarray(Math.round(s * SR), Math.round((s + 8) * SR)));
const base = segs.map((x) => hnr(x, SR));
const mixes = buildMixes();
const cleans = buildCleanVocals();

const sets = [
  { name: 'v3 默认', opts: {} },
  { name: '仅残差', opts: { maskMode: 'residual' } },
  { name: '无梳状', opts: { maskMode: 'nocomb' } },
  { name: 'voicedMin 0.1', opts: { voicedMin: 0.1 } },
  { name: 'voicedMin 0.4', opts: { voicedMin: 0.4 } },
  { name: '清音 0.3', opts: { unvoicedGain: 0.3 } },
  { name: 'bgTrim 0', opts: { bgTrim: 0 } },
  { name: 'bgTrim 0.5', opts: { bgTrim: 0.5 } },
];

for (const { name, opts } of sets) {
  const gains = segs.map((seg, i) => hnr(separate(seg, SR, opts).signal, SR) - base[i]);
  const mean = gains.reduce((a, b) => a + b, 0) / gains.length;
  const s1 = mixes.map((m) => siSdr(separate(m.mix, SR, opts).signal, m.ref));
  const s3 = cleans.map((c) => siSdr(separate(c.signal, SR, opts).signal, c.signal));
  const vr = separate(segs[0], SR, opts).stats.voicedRatio;
  console.log(`${name.padEnd(14)} S2 平均 ${mean.toFixed(2)}dB [${gains.map((g) => g.toFixed(1)).join(' ')}] voiced=${vr.toFixed(2)} | S1 [${s1.map((v) => v.toFixed(1)).join(' ')}] | S3 [${s3.map((v) => v.toFixed(1)).join(' ')}]`);
}
