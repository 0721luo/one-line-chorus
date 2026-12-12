// 职责：多人渲染的命令行入口——用它验证核心拼接，再接服务端。
//
// 用法：
//   node src/spike/render-multi.mjs --song yua --out multi1 \
//     --voices samples/tigers/voice-a.wav,samples/tigers/voice-b.wav,samples/tigers/voice-c.wav
//
// 说明：`--voices` 现在被当作"几个人的录音"。真实产品里它们来自浏览器录音；
// 这里用现成语音样本代替，是为了在没有真人录音时也能验证整条链路。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, resample } from '../core/voice/dsp.js';
import { assignLines } from '../core/assign.mjs';
import { renderMultiPerson } from '../core/multi-person.mjs';
import { computeSifeng } from '../core/sifeng.mjs';
import { formantDistance } from '../core/formant.mjs';
import { frameRatioStats, hasReliableOriginalVocal, energyShare } from '../core/voice/balance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
  return acc;
}, []));

const songId = args.song;
const outTag = args.out ?? 'multi';
const voicePaths = String(args.voices ?? '').split(',').filter(Boolean);
if (!songId || !voicePaths.length) {
  console.error('用法: --song <id> --out <tag> --voices a.wav,b.wav[,c.wav,d.wav]');
  process.exit(1);
}

const db = JSON.parse(fs.readFileSync(path.join(ROOT, 'product/songs.json'), 'utf8'));
const song = db.songs.find((s) => s.id === songId);
if (!song) { console.error(`曲库没有 ${songId}`); process.exit(1); }

const readWav = (rel) => decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, rel))));
const t0 = Date.now();

// 伴奏来自预处理时分离的 stems 目录
const stemDir = song.stemDir;   // 形如 samples/songs/.stems-xxxx
const accPath = path.join(ROOT, stemDir, 'accomp.wav');
const vocalPath = path.join(ROOT, stemDir, 'vocal.wav');
if (!fs.existsSync(accPath)) { console.error(`找不到伴奏：${accPath}`); process.exit(1); }
const acc = decodeWav(new Uint8Array(fs.readFileSync(accPath)));
const sr = acc.sampleRate;
const accompaniment = acc.channels[0];

// 原曲干声（用来定目标占比与护栏；没有可靠原唱时走回退）
let origVocal = null;
if (fs.existsSync(vocalPath)) origVocal = decodeWav(new Uint8Array(fs.readFileSync(vocalPath))).channels[0];

// ---- 一个人的"录音" = 一段说话 ----
const persons = voicePaths.map((p, i) => {
  const w = readWav(p);
  return {
    id: i,
    name: `${String.fromCharCode(65 + i)}`,
    samples: w.sampleRate === sr ? w.channels[0] : resample(w.channels[0], w.sampleRate, sr),
    rawSr: w.sampleRate,
  };
});

// ---- 分配 ----
const words = (song.words ?? []).map((w) => ({
  lineIndex: w.lineIndex, index: w.index ?? 0, text: w.text, syllables: w.syllables ?? 1,
  startSec: w.startSec, endSec: w.endSec, targetDur: Math.max(0.05, w.endSec - w.startSec),
}));
const assignment = assignLines({ lines: song.lyrics, words, personCount: persons.length });

// ---- 时间线音符：用预处理时的对齐字，兜底用 words 自身 ----
const notes = (song.words ?? []).map((w) => ({
  text: w.text, startSec: w.startSec, durSec: Math.max(0.06, w.endSec - w.startSec), midi: null,
}));

// 旋律来自原曲人声的逐字音高；这里用 transcribe 结果对齐到字上
const { transcribe, charsFromAlignment } = await import('./transcribe.mjs');
let timeline = notes;
if (origVocal) {
  const tr = transcribe(origVocal, sr);
  const chars = charsFromAlignment({ units: (song.words ?? []).map((w) => ({ text: w.text, start: w.startSec, end: w.endSec })) }, tr.notes);
  if (chars.length) timeline = chars;
}
console.log(`音源 ${persons.length} 人；歌词 ${song.words.length} 字；时间线 ${timeline.length} 个位置；分配偏差 ${(assignment.policy.syllableDeviation * 100).toFixed(0)}%`);

// ---- 目标响度：原曲有可靠原唱就对齐占比，否则回退 ----
const stats = origVocal ? frameRatioStats(origVocal, accompaniment, sr) : null;
const reliable = stats ? hasReliableOriginalVocal(stats) : false;
const shareTarget = reliable ? energyShare(origVocal, accompaniment) : null;
const guardTargetDb = reliable ? stats.p90 : null;
console.log(`原曲人声可信=${reliable}，目标占比=${shareTarget === null ? '回退' : (100 * shareTarget).toFixed(2) + '%'}，p90 目标=${guardTargetDb === null ? '—' : guardTargetDb.toFixed(2) + 'dB'}`);

// ---- 渲染 ----
const out = renderMultiPerson({
  song: { ...song, notes: timeline },
  persons,
  accompWav: { channels: [accompaniment], sampleRate: sr },
  origVocalWav: origVocal ? { channels: [origVocal], sampleRate: sr } : null,
  assignment,
  opts: { shareTarget, guardTargetDb, guardDb: 3 },
});
console.log(`合成完成：${((Date.now() - t0) / 1000).toFixed(1)}s；响度 ${JSON.stringify(out.balance)}`);
for (const p of out.perPerson) console.log(`  ${p.name}: 填 ${p.filled}，跳过 ${p.skipped}，槽位 ${p.slots.length}`);

// ---- 司凤值 ----
const perPerson = out.perPerson.map((p) => ({
  id: p.id, name: p.name,
  syllableDistances: p.rows.map((r) => r.timbreDist).filter((v) => Number.isFinite(v)),
  slots: p.slots,
}));
const sifeng = computeSifeng({
  perPerson, vocal: out.vocal, sampleRate: sr, changePointsSec: out.changePointsSec,
});
console.log(`司凤值 ${sifeng.total}：spectral ${sifeng.components.spectral.score}（${sifeng.components.spectral.detail}）`);
console.log(`        order ${sifeng.components.order.score}（${sifeng.components.order.detail}）`);
console.log(`        contrast ${sifeng.components.contrast.score}（${sifeng.components.contrast.detail}）`);

// ---- 落盘 ----
const outDir = path.join(ROOT, 'output/song');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${outTag}.wav`), encodeWav([out.mix], sr));
fs.writeFileSync(path.join(outDir, `${outTag}-vocal.wav`), encodeWav([out.vocal], sr));
fs.writeFileSync(path.join(outDir, `${outTag}-accomp.wav`), encodeWav([accompaniment], sr));
const report = {
  generatedAt: new Date().toISOString(),
  song: { id: song.id, title: song.title, durationSec: song.durationSec },
  persons: persons.map((p) => ({ id: p.id, name: p.name })),
  assignment,
  balance: out.balance,
  sifeng,
  changePointsSec: out.changePointsSec,
  perPerson: out.perPerson.map((p) => ({ id: p.id, name: p.name, filled: p.filled, skipped: p.skipped, rows: p.rows })),
};
fs.writeFileSync(path.join(outDir, `${outTag}.json`), JSON.stringify(report, null, 2), 'utf8');
console.log(`成品：output/song/${outTag}.wav（报告 ${outTag}.json）`);
