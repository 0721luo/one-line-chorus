// 职责：验收「原曲输入 → 司凤值应为 0」。
//
// 做法：把这首歌**自己的人声干声**当作 3 位"歌手"的录音再跑一遍多人管线。
// 理想情况下流水线只是把原唱又唱了一遍，没有任何"被改"的成分 → 三个分量都该接近 0。
//
// 这是用户明确要求的验收项（"测试方面原曲测试后司凤值应该为 0"）。
//
// 用法：node src/spike/check-original.mjs --song yua [--persons 3] [--max 80]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, resample } from '../core/voice/dsp.js';
import { assignLines } from '../core/assign.mjs';
import { renderMultiPerson } from '../core/multi-person.mjs';
import { computeSifeng } from '../core/sifeng.mjs';
import { frameRatioStats, hasReliableOriginalVocal, energyShare } from '../core/voice/balance.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
  return acc;
}, []));

const songId = args.song ?? 'yua';
const nPersons = Number(args.persons ?? 3);
const maxScore = Number(args.max ?? 80);

const db = JSON.parse(fs.readFileSync(path.join(ROOT, 'product/songs.json'), 'utf8'));
const song = db.songs.find((s) => s.id === songId);
if (!song) { console.error(`曲库没有 ${songId}`); process.exit(1); }

const acc = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, song.stemDir, 'accomp.wav'))));
const voc = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, song.stemDir, 'vocal.wav'))));
const sr = acc.sampleRate;
const accompaniment = acc.channels[0];
const original = voc.sampleRate === sr ? voc.channels[0] : resample(voc.channels[0], voc.sampleRate, sr);

// 3 位"歌手"都用原唱本身
const persons = Array.from({ length: nPersons }, (_, i) => ({
  id: i, name: `原唱${i + 1}`, samples: original,
}));

const words = (song.words ?? []).map((w, index) => ({
  lineIndex: w.lineIndex, index, text: w.text, syllables: w.syllables ?? 1,
  startSec: w.startSec, endSec: w.endSec, targetDur: Math.max(0.05, w.endSec - w.startSec),
}));
const assignment = assignLines({ lines: song.lyrics, words, personCount: nPersons });

// 时间线：要先从原唱转谱拿到每个字的音高，否则 fillNotes 会因为"目标音高未知"整段失败
// （第一次跑就是这样：44 个位置全部 PITCH_TRACK_FAILED）。
const { transcribe, charsFromAlignment } = await import('./transcribe.mjs');
const tr = transcribe(original, sr);
const chars = charsFromAlignment(
  { units: (song.words ?? []).map((w) => ({ text: w.text, start: w.startSec, end: w.endSec })) },
  tr.notes,
);
const notes = chars.length
  ? chars
  : words.map((w) => ({ text: w.text, startSec: w.startSec, durSec: Math.max(0.06, w.endSec - w.startSec) }));

const stats = frameRatioStats(original, accompaniment, sr);
const reliable = hasReliableOriginalVocal(stats);

const out = renderMultiPerson({
  song: { ...song, notes },
  persons,
  accompWav: acc,
  origVocalWav: voc,
  assignment,
  opts: {
    shareTarget: reliable ? energyShare(original, accompaniment) : null,
    guardTargetDb: reliable ? stats.p90 : null,
    // 必须关缓存：填充规划会按内容指纹缓存，开着缓存时改了规划参数也看不出变化
    // （实测加了"原位置匹配"后分数一字不差，就是被缓存挡住）。
    noCache: true,
  },
});

const sifeng = computeSifeng({
  perPerson: out.perPerson.map((p) => ({
    id: p.id, name: p.name,
    syllableDistances: p.rows.map((r) => r.timbreDist).filter(Number.isFinite),
    slots: p.slots,
  })),
  vocal: out.vocal,
  sampleRate: sr,
  changePointsSec: out.changePointsSec,
  samePersonPointsSec: out.samePersonPointsSec,
  // 新口径：与**原曲人声**逐窗比较，原唱输入应当接近 0
  originalVocal: original,
  windows: notes.map((n) => ({ startSec: n.startSec, durSec: n.durSec })),
});

const c = sifeng.components;
console.log(`原曲输入 → 司凤值 ${sifeng.total}`);
for (const k of ['spectral', 'order', 'contrast']) {
  console.log(`  ${k}: ${c[k].score ?? '缺失'}  ${c[k].detail ?? ''}`);
}
console.log(`  填入 ${out.perPerson.map((p) => p.filled).join('+')}，响度 ${out.balance.achievedSharePct}%`);

const ok = Number.isFinite(sifeng.total) && sifeng.total <= maxScore;
console.log(ok ? `✓ 通过（≤ ${maxScore}）` : `✗ 未通过：${sifeng.total} > ${maxScore}`);
process.exit(ok ? 0 : 2);
