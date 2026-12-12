// 职责：把曲库歌词换成**官方歌词**，时间轴沿用对齐结果。
//
// 背景：用户要求"歌词尽可能从官方获得，不要通过语音识别"。
// 官方 LRC 的时间戳对应官方母带，跟我们下载的版本时长不同（《起风了》官方 4:38、我们 4:57），
// 直接套会整段错位；所以这里只用官方**文字**，时间从我们自己的对齐结果推。
//
// 做法（可逐首复核）：
//   1. 每首歌人工锚定"这段音频从官方歌词的第几行开始"（ANCHORS 表，依据是 ASR 首行与官方首行对照）；
//   2. 取从锚点起的连续若干行作为新的 lyrics；
//   3. 把原来 K 段 ASR 行的时间范围，按比例分给这 L 行官方歌词（保留行间空隙）；
//   4. 每行内部把字均匀铺开，得到新的逐字时间。
//
// 用法：node src/spike/retarget-lyrics.mjs [--dry] [--song x]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
  return acc;
}, []));

// 锚点：这段 62 秒音频从官方歌词的第几行开始（0 基）。
// 依据：ASR 第一行 vs 官方歌词逐行对照，例如
//   雨爱 ASR「听雨的声音一滴滴清晰」= 官方第 6 行
//   奇迹再现 ASR「新的风暴已经出现」  = 官方第 6 行
//   孤勇者 ASR「爱你孤身走暗巷…」    = 官方第 9 行
//   起风了 ASR「…一笑生花 / 我仍感叹于世界之大」 = 官方第 49 行
//   幸福定义 ASR「痛苦始终不能改变你」 = 官方第 27 行
//   两只老虎 从头开始
const ANCHORS = { yua: 6, miracle: 6, guyong: 9, qifeng: 47, happy: 29, tiger: 0 };
const MAX_LINES = 12;

// 只去掉真正的标点：保留字母和空格（"Rainie love" 不能变成 "Rainielove"）
const clean = (s) => String(s).replace(/[^\u4e00-\u9fa5a-zA-Z ]/g, '').replace(/\s+/g, ' ').trim();
const DB = path.join(ROOT, 'product/songs.json');
const db = JSON.parse(fs.readFileSync(DB, 'utf8'));

const report = [];
for (const song of db.songs) {
  if (args.song && song.id !== args.song) continue;
  const file = path.join(ROOT, `product/lyrics/${song.id}.txt`);
  if (!fs.existsSync(file)) { report.push(`${song.id}: 跳过（没有官方歌词文件）`); continue; }
  const official = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((s) => clean(s)).filter(Boolean);
  const start = ANCHORS[song.id];
  if (!Number.isInteger(start)) { report.push(`${song.id}: 跳过（没有锚点）`); continue; }

  // 取锚点起的连续若干行：最多 12 行，且不超过文件剩余
  const slice = official.slice(start, Math.min(official.length, start + MAX_LINES));
  if (slice.length < 4) { report.push(`${song.id}: 锚点后不足 4 行，跳过`); continue; }

  const asr = song.lyrics;
  const K = asr.length;
  const L = slice.length;

  const lyrics = [];
  const words = [];
  for (let j = 0; j < L; j += 1) {
    // 这行官方歌词覆盖哪几段 ASR 行（按比例分配，行间空隙保留）
    const from = Math.min(K - 1, Math.floor((j * K) / L));
    const to = Math.min(K - 1, Math.max(from, Math.ceil(((j + 1) * K) / L) - 1));
    const startSec = asr[from].startSec;
    const endSec = asr[to].endSec;
    const text = slice[j];
    const chars = [...text];
    lyrics.push({ index: j, text, startSec, endSec });

    // 行内逐字均匀铺开
    const span = Math.max(0.2, endSec - startSec);
    const merged2 = [];
    for (const ch of chars) {
      if (ch === ' ' && merged2.length) merged2[merged2.length - 1] += ' ';
      else merged2.push(ch);
    }
    merged2.forEach((ch, i) => {
      words.push({
        lineIndex: j,
        text: ch,
        syllables: 1,
        startSec: +(startSec + (span * i) / chars.length).toFixed(3),
        endSec: +(startSec + (span * (i + 1)) / chars.length).toFixed(3),
      });
    });
  }

  if (!args.dry) {
    song.lyrics = lyrics;
    song.words = words;
    song.lyricsSource = 'official';
    song.lyricsAnchorLine = start;
    song.lyricsFile = `product/lyrics/${song.id}.txt`;
  }
  report.push(`${song.id}: ${L} 句 / ${words.length} 字，锚点第 ${start} 行 → 首句「${slice[0]}」，末句「${slice[L - 1]}」`);
}

if (!args.dry) fs.writeFileSync(DB, JSON.stringify(db, null, 2) + '\n', 'utf8');
console.log(report.join('\n'));
