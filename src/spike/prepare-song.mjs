// 职责：把一首歌的片段预处理成"曲库条目"——分离、扒谱、逐字对齐，产出带时间的歌词词条。
//
// 为什么单独写：`run-song.mjs` 是"整首换唱"的端到端脚本，会一路跑到合成；
// 曲库只需要到"有伴奏 + 有逐字时间"为止，而且每首歌都要能被多人共享复用。
//
// 用法：
//   node src/spike/prepare-song.mjs --id yua --song samples/songs/yua-clip.wav \
//     --title 雨爱 --artist 杨丞琳 --clip-start 20 \
//     --lyrics "窗外的天气|就像是你多变的表情|下雨了|雨陪我哭泣"
//
// 产出：`product/songs.json`（合并写入），每首歌含 lines[] 与 words[]（时间相对片段起点）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { separateSong, separatorAvailable } from '../core/separator.mjs';
import { alignerAvailable, runAligner } from '../core/aligner.mjs';
import { transcribe, charsFromAlignment } from './transcribe.mjs';
import { decodeWav } from '../core/voice/dsp.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, arr) => {
    if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
    return acc;
  }, []),
);

const id = args.id;
const songRel = args.song;
if (!id || !songRel) {
  console.error('用法: --id <id> --song <相对路径> [--title ..] [--artist ..] [--clip-start 20] [--lyrics "句1|句2|..."]');
  process.exit(1);
}
const clipStart = Number(args['clip-start'] ?? 0);
let lines = String(args.lyrics ?? '').split('|').map((s) => s.trim()).filter(Boolean);
const fromAsr = args['from-asr'] !== undefined;
if (!lines.length && !fromAsr) { console.error('缺少 --lyrics（用 | 分隔四句）或 --from-asr N'); process.exit(1); }

const songPath = path.join(ROOT, songRel);
const t0 = Date.now();
if (!separatorAvailable()) { console.error('分离器不可用'); process.exit(1); }

// ---- 1. 分离 ----
const sep = separateSong(songPath, {});
if (!sep.ok) { console.error(`分离失败：${sep.message}`); process.exit(1); }
console.log(`[1/3 分离] ${sep.cached ? '命中缓存' : '新分离'}（${((Date.now() - t0) / 1000).toFixed(1)}s）`);

// ---- 2. 扒谱（只要音数，用来校验对齐质量）----
const voc = decodeWav(new Uint8Array(fs.readFileSync(sep.vocalPath)));
const tr = transcribe(voc.channels[0], voc.sampleRate);
console.log(`[2/3 扒谱] ${tr.notes.length} 个音符，平均 ${(tr.notes.reduce((s, n) => s + n.durSec, 0) / Math.max(1, tr.notes.length)).toFixed(3)}s`);

// ---- 3. 逐字对齐 ----
// 注意：对齐器自己跑 ASR，识别文本不一定等于我给的歌词。做法是：
// 用**我给的四句歌词的字数**切分它返回的字序列，时间取对齐器的时间。
// 这样即使识别有偏差，每句的起止时间仍落在真实演唱位置上（差一两个字，可接受）。
let words = [];
let alignText = null;
if (alignerAvailable()) {
  const al = runAligner(sep.vocalPath, {});
  if (al?.units?.length) {
    alignText = al.text;
    const units = al.units;
    // `--from-asr N`：这段话的歌词我未必猜得准（实测《两只老虎》20–49s 段实际唱的是
    // "跑得快、一只没有耳朵"，和我给的四句对不上）。这时改用对齐器识别出的字，
    // 按等字数切成 N 行，保证 **UI 显示的歌词一定和音频里真的唱的东西一致**。
    if (fromAsr) {
      const nLines = Math.max(1, Number(args['from-asr']) || 4);
      const usableUnits = units.filter((u) => /[\u4e00-\u9fffA-Za-z0-9]/.test(String(u.text ?? '')));
      const per = Math.ceil(usableUnits.length / nLines);
      lines = [];
      for (let i = 0; i < nLines; i += 1) {
        const seg = usableUnits.slice(i * per, (i + 1) * per);
        if (!seg.length) break;
        lines.push(seg.map((u) => u.text).join(''));
      }
      usableUnits.forEach((u, idx) => {
        words.push({
          lineIndex: Math.min(nLines - 1, Math.floor(idx / per)),
          text: u.text ?? '',
          syllables: 1,
          startSec: +(u.startSec ?? u.start ?? 0).toFixed(3),
          endSec: +(u.endSec ?? u.end ?? 0).toFixed(3),
        });
      });
    } else {
      // 按给定歌词的字数顺序分配
      let cursor = 0;
      lines.forEach((line, lineIndex) => {
        const need = Array.from(line).filter((c) => /[\u4e00-\u9fff]/.test(c)).length;
        const slice = units.slice(cursor, cursor + need);
        cursor += need;
        for (const u of slice) {
          words.push({
            lineIndex,
            text: u.text ?? '',
            syllables: 1,
            startSec: +(u.startSec ?? u.start ?? 0).toFixed(3),
            endSec: +(u.endSec ?? u.end ?? 0).toFixed(3),
          });
        }
      });
    }
  }
}
if (!words.length) {
  // 兜底：按音符合并成每句等分（没有对齐器时）
  console.warn('[3/3 对齐] 对齐器不可用，退回按句等分时间');
  const dur = voc.channels[0].length / voc.sampleRate;
  const per = dur / lines.length;
  lines.forEach((line, lineIndex) => {
    for (const ch of Array.from(line)) {
      if (!/[\u4e00-\u9fff]/.test(ch)) continue;
      const k = words.filter((w) => w.lineIndex === lineIndex).length;
      words.push({ lineIndex, text: ch, syllables: 1, startSec: +(lineIndex * per + k * 0.2).toFixed(3), endSec: +(lineIndex * per + (k + 1) * 0.2).toFixed(3) });
    }
  });
}
console.log(`[3/3 对齐] ${words.length} 个字，覆盖 ${lines.length} 句；对齐文本「${String(alignText ?? '').slice(0, 30)}…」`);

// ---- 4. 写曲库 ----
const outPath = path.join(ROOT, 'product/songs.json');
const db = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, 'utf8')) : { songs: [] };
const entry = {
  id,
  title: args.title ?? id,
  artist: args.artist ?? '',
  clipStartSec: clipStart,
  durationSec: +(voc.channels[0].length / voc.sampleRate).toFixed(2),
  ready: true,
  audioUrl: `/media/songs/${id}-clip.wav`,
  accompUrl: `/media/songs/${id}-accomp.wav`,
  vocalUrl: `/media/songs/${id}-vocal.wav`,
  sourceSong: songRel,
  stemDir: path.relative(ROOT, path.dirname(sep.accompPath)).replace(/\\/g, '/'),
  lyrics: lines.map((text, index) => ({
    index,
    text,
    syllables: Array.from(text).filter((c) => /[\u4e00-\u9fffA-Za-z0-9]/.test(c)).length,
    startSec: words.find((w) => w.lineIndex === index)?.startSec ?? null,
    endSec: [...words].reverse().find((w) => w.lineIndex === index)?.endSec ?? null,
  })),
  words,
  preparedAt: new Date().toISOString(),
};
db.songs = db.songs.filter((s) => s.id !== id).concat(entry).sort((a, b) => a.id.localeCompare(b.id));
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(db, null, 2), 'utf8');
console.log(`完成：${id}（${entry.durationSec}s，${words.length} 字）→ ${path.relative(ROOT, outPath)}`);
