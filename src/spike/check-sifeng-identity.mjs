// 职责：证明"同一段原曲输入 → 该段评分为 0"这条指标性质成立。
//
// 用户要求："原曲同片段评分为 0，而不是全部输入后为 0。"
// 也就是：**评分的参照物必须是"同一段原曲"**，同一段音频与自己比，三个分量都必须是 0。
//
// 这个测试不跑合成管线，直接喂给评分器：
//   1) 成品人声 === 原曲人声（完全同一段信号）→ spectral 必须 0
//   2) 源顺序与落位顺序完全一致 → order 必须 0
//   3) 换人点两侧谱包络完全一致（同一信号）→ contrast 必须 0 或缺失
//
// 用法：node src/spike/check-sifeng-identity.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav } from '../core/voice/dsp.js';
import { computeSifeng } from '../core/sifeng.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
  return acc;
}, []));

const songId = args.song ?? 'yua';
const db = JSON.parse(fs.readFileSync(path.join(ROOT, 'product/songs.json'), 'utf8'));
const song = db.songs.find((s) => s.id === songId);
if (!song) { console.error(`曲库没有 ${songId}`); process.exit(1); }

const voc = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, song.stemDir, 'vocal.wav'))));
const sr = voc.sampleRate;
const original = voc.channels[0];

// 取前 8 个词的窗口，构造"成品 === 原曲"的理想情形
const words = (song.words ?? []).slice(0, 8);
const windows = words.map((w) => ({ startSec: w.startSec, durSec: Math.max(0.06, w.endSec - w.startSec) }));

// 顺序完全一致：每个人拿到的源位置就是它的落位顺序
const perPerson = [{
  id: 0, name: '原唱',
  syllableDistances: [0, 0, 0, 0],
  slots: words.map((w, i) => ({ at: w.startSec, sourceKey: i })),
}];

// 单人输入 = 没有换人点 → contrast 不适用（缺失），由权重按比例重分。
// 之前我硬造了两个"换人点"来测，结果必然失败：真实演唱在换点两侧的字本来就不同，
// 80ms 窗口的谱包络差异反映的是"前后两个字不一样"，不是"换了一个人"。
// 换人对比只在**多个人**时才成立，所以身份测试里它必须是缺失。
const changePoints = [];
const samePerson = [words[1].startSec, words[2].startSec, words[4].startSec, words[5].startSec];

const sifeng = computeSifeng({
  perPerson,
  vocal: original,          // 成品就是原曲
  originalVocal: original,  // 参照物也是同一段
  sampleRate: sr,
  windows,
  changePointsSec: changePoints,
  samePersonPointsSec: samePerson,
});

const c = sifeng.components;
console.log(`同片段自比 → 司凤值 ${sifeng.total}`);
for (const k of ['spectral', 'order', 'contrast']) {
  console.log(`  ${k}: ${c[k].score ?? '缺失'}  ${c[k].detail ?? ''}`);
}

const problems = [];
if (c.spectral.score !== 0) problems.push(`spectral=${c.spectral.score}（应为 0）`);
if (c.order.score !== 0) problems.push(`order=${c.order.score}（应为 0）`);
if (c.contrast.score !== null && c.contrast.score > 0) problems.push(`contrast=${c.contrast.score}（应为 0 或缺失）`);
if (sifeng.total !== 0) problems.push(`total=${sifeng.total}（应为 0）`);

if (problems.length) {
  console.error('✗ 未通过：' + problems.join('；'));
  process.exit(2);
}
console.log('✓ 通过：同一段原曲与自身比较，司凤值为 0');
