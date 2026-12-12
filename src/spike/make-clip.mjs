// 职责：自动找一首歌的"高潮起点"，并从那里切一段固定长度的片段。
//
// 为什么用能量法而不是手工标注：曲库要扩到 6 首、每首都要 12 句，
// 手工试听标注来不及；而"高潮 = 持续能量最高的那段"在流行歌里基本成立。
// 实在偏了可以拿 --start 覆盖。
//
// 用法：
//   node src/spike/make-clip.mjs --in samples/songs/yua-full.wav --out samples/songs/yua-clip.wav --len 60
//   node src/spike/make-clip.mjs ... --start 42.5    # 手动指定起点

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeWav } from '../core/voice/dsp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
  return acc;
}, []));

const inPath = path.join(ROOT, args.in);
const outPath = path.join(ROOT, args.out);
const lenSec = Number(args.len ?? 60);
const ffmpeg = path.join(ROOT, '.cache/ffmpeg/ffmpeg.exe');

// 1) 统一成 44.1k 单声道 16bit（若已是则原地重写也无妨）
const tmp = path.join(ROOT, '.cache', `norm-${Date.now()}.wav`);
fs.mkdirSync(path.dirname(tmp), { recursive: true });
execFileSync(ffmpeg, ['-y', '-i', inPath, '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', tmp], { stdio: 'ignore' });

const wav = decodeWav(new Uint8Array(fs.readFileSync(tmp)));
fs.unlinkSync(tmp);
const sr = wav.sampleRate;
const s = wav.channels[0];
const totalSec = s.length / sr;

let startSec = Number(args.start);
if (!Number.isFinite(startSec)) {
  // 2) 逐秒 RMS → 找 lenSec 窗口里平均能量最大的起点
  const perSec = Math.floor(totalSec);
  const rms = new Float64Array(perSec);
  for (let t = 0; t < perSec; t += 1) {
    let sum = 0;
    const from = t * sr;
    const to = Math.min(s.length, from + sr);
    for (let i = from; i < to; i += 1) sum += s[i] * s[i];
    rms[t] = Math.sqrt(sum / Math.max(1, to - from));
  }
  const win = Math.max(8, Math.min(Math.floor(lenSec), perSec));
  let best = 0, bestSum = -1;
  for (let t = 0; t + win <= perSec; t += 1) {
    let sum = 0;
    for (let k = 0; k < win; k += 1) sum += rms[t + k];
    if (sum > bestSum) { bestSum = sum; best = t; }
  }
  startSec = best;
}

const endSec = Math.min(totalSec, startSec + lenSec);
if (endSec - startSec < 10) {
  console.error(`片段太短：${(endSec - startSec).toFixed(1)}s（总长 ${totalSec.toFixed(1)}s）`);
  process.exit(1);
}

execFileSync(ffmpeg, [
  '-y', '-ss', String(startSec), '-to', String(endSec), '-i', inPath,
  '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', outPath,
], { stdio: 'ignore' });

console.log(JSON.stringify({
  out: path.relative(ROOT, outPath),
  sourceDurationSec: +totalSec.toFixed(1),
  chorusStartSec: +startSec.toFixed(1),
  clipDurationSec: +(endSec - startSec).toFixed(1),
}));
