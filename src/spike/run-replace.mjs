// 职责：通用的人声替换命令行——保留原曲伴奏，只换人声。
// 用法：
//   node src/spike/run-replace.mjs --melody <旋律.json> --accompaniment <伴奏.wav> --voice <人声源.wav> [--out <标签>]
//   node src/spike/run-replace.mjs --melody src/spike/melodies/liang-zhi-lao-hu.json \
//        --accompaniment samples/tigers/BV1BndAYHEjg-22k.wav \
//        --voice samples/web/BV1tsCFzMEqc-22k.wav --out tigers-mix

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, peak } from '../core/voice/dsp.js';
import { replaceVocal } from '../core/replace-vocal.mjs';
import { alignerAvailable, runAligner } from '../core/aligner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'output', 'replace');
fs.mkdirSync(OUT, { recursive: true });

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    o[k] = v;
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
const melodyPath = args.melody ?? 'src/spike/melodies/liang-zhi-lao-hu.json';
const accPath = args.accompaniment;
const voicePath = args.voice ?? 'samples/web/BV1tsCFzMEqc-22k.wav';
const tag = args.out ?? 'replace';
if (!accPath) { console.error('必须用 --accompaniment 指定伴奏文件'); process.exit(2); }

const melody = JSON.parse(fs.readFileSync(path.join(ROOT, melodyPath), 'utf8'));
const accWav = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, accPath))));
const voiceWav = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, voicePath))));
const SR = accWav.sampleRate;

console.log('=== 保留伴奏、只换人声 ===');
console.log(`  旋律：${melody.name ?? melodyPath}（${melody.degrees.length} 音 / ${melody.degrees.reduce((s, d) => s + d[1], 0)} 拍）`);
console.log(`  伴奏：${accPath}（${(accWav.channels[0].length / SR).toFixed(1)}s，${SR}Hz）`);
console.log(`  人声源：${voicePath}（${(voiceWav.channels[0].length / voiceWav.sampleRate).toFixed(1)}s）`);

// 可选：强制对齐（FunASR Paraformer）。可用就用来切音节，不可用自动回退到启发式切分。
let aligned = null;
if (!args.noalign && alignerAvailable()) {
  console.log('  强制对齐：FunASR Paraformer（字级时间戳）…');
  aligned = runAligner(path.join(ROOT, voicePath), { force: args.forcealign === true });
  if (aligned) console.log(`    识别 ${aligned.units.length} 个字，文本「${aligned.text.slice(0, 40)}${aligned.text.length > 40 ? '…' : ''}」`);
  else console.log('    对齐器不可用，回退到启发式切分');
} else if (args.noalign) console.log('  强制对齐：已用 --noalign 关闭');

const res = replaceVocal({
  accompaniment: accWav.channels[0],
  sampleRate: SR,
  melody,
  voice: voiceWav.channels[0],
  opts: {
    ...(aligned ? { aligned } : {}),
    // 人声源的降噪+分离结果按"文件+修改时间"缓存，换旋律/伴奏时不用重算
    cacheKey: `${voicePath}|${fs.statSync(path.join(ROOT, voicePath)).mtimeMs}|${SR}`,
    ...(args.nocache ? { noCache: true } : {}),
    ...(args.bpm ? { forceBpm: Number(args.bpm) } : {}),
    ...(args.fill ? { durationFill: Number(args.fill) } : {}),
    ...(args.noreverb ? { reverb: false } : {}),
  },
});
if (res.ok === false) { console.error(`失败：${res.code} ${res.message}`); process.exit(1); }

const r = res.report;
console.log('\n--- 对齐 ---');
console.log(`  ${r.alignment.bpm} BPM，相位 ${r.alignment.phaseSec}s，每拍 ${r.alignment.beatSec}s`);
if (r.tempoPrior) console.log(`  速度先验：伴奏一遍旋律约 ${r.tempoPrior.passPeriodSec}s（自相似 ${r.tempoPrior.similarity}）→ ${r.tempoPrior.priorBpm ?? '—'} BPM${r.tempoPrior.applied ? '（已采用）' : '（相似度过低，未采用）'}`);
console.log(`  边界命中起音峰 ${r.alignmentQuality.hit}/${r.alignmentQuality.total}（${(r.alignmentQuality.rate * 100).toFixed(0)}%）；边界通量 ${r.alignmentQuality.boundaryFlux} vs 全曲均值 ${r.alignmentQuality.trackMeanFlux}`);
console.log('--- 调性 ---');
console.log(`  主音音级 ${r.key.tonicPc}（${r.key.mode}），K-S 相关 ${r.key.score}（次优 ${r.key.secondBest}）`);
console.log(`  人声八度：整体移 ${r.vocalOctave.shift} 个八度，覆盖 ${r.vocalOctave.coverage}/${melody.degrees.length} 个音`);
console.log('--- 人声 ---');
console.log(`  候选音节 ${r.voice.candidates} 个${r.voice.spans ? `（扫描 ${r.voice.spans} 个跨度）` : `（活跃段 ${r.voice.regions}）`}，${r.retried} 个音用到备选`);
if (r.voice.prepMs !== undefined) console.log(`  预处理 ${(r.voice.prepMs / 1000).toFixed(1)}s${r.voice.prepCached ? '（命中缓存）' : ''}，候选扫描 ${((r.voice.scanMs ?? 0) / 1000).toFixed(1)}s`);
if (r.pitch) console.log(`  音高误差：中位 ${r.pitch.medianCents} 音分，最大 ${r.pitch.maxCents} 音分（${r.pitch.measured}/${melody.degrees.length} 可测）`);
if (r.stretch) console.log(`  变速：${r.stretch.inRange} 个音在 0.8~1.2 倍内，${r.stretch.sustained} 个音走延音（不变速），${r.stretch.overCompressed} 个音压缩到 0.8 倍以下；时长比范围 ${r.stretch.min}~${r.stretch.max}`);
console.log('--- 伴奏保真 ---');
console.log(`  mix − 人声 与原伴奏的最大逐样本差 = ${r.accompanimentMaxSampleDiff}${r.accompanimentMaxSampleDiff === 0 ? '（完全一致）' : ''}`);
console.log(`  成品峰值 ${r.peak}${r.vocalScaledToAvoidClipping ? '（已降人声增益避免过载，伴奏未动）' : ''}`);

fs.writeFileSync(path.join(OUT, `${tag}.wav`), encodeWav([res.mix], SR));
fs.writeFileSync(path.join(OUT, `${tag}-vocal.wav`), encodeWav([res.vocalBus], SR));
fs.writeFileSync(path.join(OUT, `${tag}-accomp.wav`), encodeWav([res.accompaniment], SR));
fs.writeFileSync(path.join(OUT, `${tag}-baseline.wav`), encodeWav([res.baseline], SR));
fs.writeFileSync(path.join(OUT, `${tag}.json`), JSON.stringify({
  generatedAt: new Date().toISOString(), melody: melodyPath, accompaniment: accPath, voice: voicePath,
  baselinePath: path.join(OUT, `${tag}-baseline.wav`), ...r,
}, null, 2), 'utf8');
console.log(`\n成品：output/replace/${tag}.wav`);
console.log(`  人声总线 ${tag}-vocal.wav；伴奏总线 ${tag}-accomp.wav；基线 ${tag}-baseline.wav；报告 ${tag}.json`);
