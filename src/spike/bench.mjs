// 职责：逐环节测速——同一份输入跑一遍完整流水线，记录每个环节的墙钟耗时，
// 并给出"实时倍率"（处理耗时 / 音频时长）。用于发现瓶颈、对比配置。
// 用法：node src/spike/bench.mjs [--repeat N] [--song X] [--voice A,B,C]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav } from '../core/voice/dsp.js';
import { separateSong, separatorAvailable } from '../core/separator.mjs';
import { transcribe } from './transcribe.mjs';
import { alignerAvailable, runAligner } from '../core/aligner.mjs';
import { fillNotes } from '../core/fill-notes.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    o[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return o;
}
const args = parseArgs(process.argv.slice(2));
const songPath = args.song ?? 'samples/tigers/BV1BUCwz8Ee6-22k.wav';
const voicePaths = String(args.voice ?? 'samples/tigers/voice-a.wav,samples/tigers/voice-b.wav,samples/tigers/voice-c.wav,samples/tigers/voice-d.wav').split(',');

const t0 = Date.now();
const marks = [];
const mark = (name, extra = '') => marks.push({ name, ms: Date.now() - t0, extra });

// S1
mark('开始');
const sep = separateSong(path.join(ROOT, songPath), {});
if (!sep.ok) { console.error('分离失败：', sep.message); process.exit(1); }
mark('S1 分离', sep.cached ? '命中缓存' : '新分离');

const accWav = decodeWav(new Uint8Array(fs.readFileSync(sep.accompPath)));
const vocWav = decodeWav(new Uint8Array(fs.readFileSync(sep.vocalPath)));
const SR = accWav.sampleRate;
const audioSec = accWav.channels[0].length / SR;
mark('解码 WAV');

// S2
const tr = transcribe(vocWav.channels[0], SR);
mark('S2 扒谱', `${tr.notes.length} 音符`);

// S3
const voices = [];
for (const vp of voicePaths) {
  const aligned = alignerAvailable() ? runAligner(path.join(ROOT, vp), {}) : null;
  voices.push({
    path: vp,
    samples: decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, vp)))).channels[0],
    aligned,
    cacheKey: `${vp}|${fs.statSync(path.join(ROOT, vp)).mtimeMs}|${SR}`,
  });
}
mark(`S3 分词+解码（${voices.length} 个音源）`);

// S2b
const vocalAlign = alignerAvailable() ? runAligner(sep.vocalPath, {}) : null;
const { charsFromAlignment } = await import('./transcribe.mjs');
const charNotes = vocalAlign ? charsFromAlignment(vocalAlign, tr.notes) : [];
mark('S2b 逐字对齐', `${charNotes.length} 字`);
const timeline = charNotes.length ? charNotes.map((c) => ({ startSec: c.startSec, durSec: c.durSec, midi: c.midi, text: c.text })) : tr.notes;

// S4 + S5
const res = fillNotes({
  accompaniment: accWav.channels[0],
  sampleRate: SR,
  notes: timeline,
  voices,
  opts: {},
});
mark('S4+S5 填入与合成', res.ok ? `${res.report.filled}/${res.report.notes}` : res.code);
if (res.ok === false) { console.error(res.message); process.exit(1); }

const total = Date.now() - t0;
console.log('=== 逐环节耗时 ===');
console.log(`  音频时长 ${audioSec.toFixed(1)}s，${voices.length} 个音源\n`);
let prev = 0;
for (const m of marks) {
  const d = m.ms - prev;
  prev = m.ms;
  const pct = ((d / total) * 100).toFixed(1).padStart(5);
  console.log(`  ${m.name.padEnd(28)} ${(d / 1000).toFixed(1).padStart(7)}s  ${pct}%  ${m.extra}`);
}
console.log(`  ${'合计'.padEnd(28)} ${(total / 1000).toFixed(1).padStart(7)}s  100.0%`);
console.log(`\n  实时倍率：${(total / 1000 / audioSec).toFixed(1)}× 实时（1 秒音频需 ${(total / 1000 / audioSec).toFixed(2)} 秒处理）`);
const r = res.report;
console.log(`\n  填入 ${r.filled}/${r.notes}，跳过 ${r.skipped}，复制 ${r.duplicatedSyllables}，八度 ${r.vocalOctave.shift}`);
fs.writeFileSync(path.join(ROOT, 'output', 'bench.json'), JSON.stringify({ songPath, voices: voicePaths, audioSec, totalMs: total, marks }, null, 2), 'utf8');
console.log('  结果：output/bench.json');
